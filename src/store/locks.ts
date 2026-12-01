// The project's private lock store. A lock is one row in .work/locks.db naming the process that
// owns it: the machine, its boot and the process start time, so a waiter can tell a dead owner
// (gone, a zombie, or a reused pid) from a live one without trusting a bare pid. Each acquisition
// also leaves an owner marker file named by its random token. The marker is removed before the
// row, so a release whose row delete fails still leaves a vacant scope that another process can
// reclaim, and a release is bound to its own token rather than to a reused name.
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema, type Scope } from 'effect'
import { Rationale, Refusal, refuse } from '../domain/project/values.ts'
import { lockPath } from './path.ts'

const text = (path: string): string | null => {
  try {
    const value = readFileSync(path, 'utf8').trim()
    return value === '' ? null : value
  } catch { return null }
}

// A stable machine identity: the system machine id when there is one, otherwise a random id
// persisted in the user's state directory. The hostname is not unique (containers and CI runners
// reuse it) and not stable (a recreated container gets a new one), so it is only the last resort.
const persistedMachine = (): string | null => {
  const home = process.env.HOME
  if (!home) return null
  const area = join(home, '.local', 'state', 'aristoteles')
  const path = join(area, 'machine-id')
  const existing = text(path)
  if (existing) return existing
  try {
    mkdirSync(area, { recursive: true, mode: 0o700 })
    const id = randomBytes(16).toString('hex')
    writeFileSync(path, id + '\n', { flag: 'wx', mode: 0o600 })
    return id
  } catch {
    return text(path)
  }
}

const MACHINE = text('/etc/machine-id') ?? text('/var/lib/dbus/machine-id') ?? persistedMachine() ?? hostname()
const BOOT = text('/proc/sys/kernel/random/boot_id') ?? ''

interface ProcessInfo { readonly state: string; readonly started: number }
const processInfo = (pid: number): ProcessInfo | null => {
  let stats: string
  try { stats = readFileSync(`/proc/${pid}/stat`, 'utf8') } catch { return null }
  const close = stats.lastIndexOf(')')
  if (close < 0) return null
  const fields = stats.slice(close + 2).trim().split(/\s+/u)
  const started = Number(fields[19])
  return { state: fields[0] ?? '', started: Number.isSafeInteger(started) ? started : 0 }
}
const OWN_START = processInfo(process.pid)?.started ?? 0

const LOCK = `CREATE TABLE IF NOT EXISTS project_lock (
  name TEXT NOT NULL PRIMARY KEY,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  boot TEXT NOT NULL DEFAULT '',
  started INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL,
  acquired INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`
interface Row {
  readonly pid: number
  readonly host: string
  readonly boot: string
  readonly started: number
  readonly token: string
}

const failure = () => refuse('Unavailable', Rationale.make('The project lock store could not be read.'))
const io = <A>(operation: () => A): Effect.Effect<A, Refusal> => Effect.try({
  try: operation,
  catch: (error) => Schema.is(Refusal)(error) ? error : failure(),
})
const symbolic = (path: string) => refuse('Unavailable', Rationale.make(
  `${path} is a symbolic link. The project lock store must be a plain file.`,
))
const plainArea = (path: string) => refuse('Unavailable', Rationale.make(
  `${path} is not a plain directory. The project's .work area must be a real directory.`,
))
const plainMarker = (path: string) => refuse('Unavailable', Rationale.make(
  `${path} is not a plain directory. The lock owner markers must be plain files in a real directory.`,
))

// An acquisition leaves an empty marker file named by its token beside the lock store. A row
// whose token names no marker is a released scope: the release removes the marker before the
// row, so a row delete that failed while the store was unwritable can still be reclaimed.
const markerArea = (path: string): string => join(dirname(path), 'lock-owners')
const markerPath = (path: string, token: string): string => join(markerArea(path), token)
const ownMarker = (path: string, token: string): void => {
  const area = markerArea(path)
  try {
    mkdirSync(area, { recursive: true, mode: 0o700 })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTDIR'))) {
      throw error
    }
  }
  if (!lstatSync(area).isDirectory()) throw plainMarker(area)
  const marker = markerPath(path, token)
  const fd = openSync(marker, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  closeSync(fd)
}
const dropMarker = (path: string, token: string): void => {
  if (token === '') return
  try {
    unlinkSync(markerPath(path, token))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
}
const dropMarkerQuietly = (path: string, token: string): void => {
  try { dropMarker(path, token) } catch { /* a stale marker cannot block a takeover */ }
}
const markerPresent = (path: string, token: string): boolean => {
  if (token === '') return true
  try {
    lstatSync(markerPath(path, token))
    return true
  } catch { return false }
}

// A lock store written before the owner columns existed cannot be checked for a reused pid or a
// reboot, so its rows are reset once instead of being trusted forever. A row without its token
// is reset for the same reason: it cannot be bound to its acquisition.
const prepare = (db: Database): void => {
  db.exec(LOCK)
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(project_lock)').all().map(({ name }) => name)
  if (!columns.includes('boot') || !columns.includes('started') || !columns.includes('token')) {
    db.exec('DROP TABLE project_lock;')
    db.exec(LOCK)
  }
}

const store = (dir: string): Database => {
  const path = lockPath(dir)
  const area = dirname(path)
  try {
    mkdirSync(area, { recursive: true, mode: 0o700 })
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTDIR')) {
      throw plainArea(area)
    }
    throw error
  }
  if (!lstatSync(area).isDirectory()) throw plainArea(area)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP') throw symbolic(path)
    throw error
  }
  try {
    if (!fstatSync(fd).isFile()) throw symbolic(path)
  } finally { closeSync(fd) }
  const db = new Database(path)
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    db.transaction(() => prepare(db)).immediate()
  } catch (error) {
    db.close()
    throw error
  }
  return db
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

// A same-machine row is live only when its boot matches, its process exists, it is not a zombie
// and its start time is the one this pid has now. A different boot or start time is a stale row
// from a reboot or a reused pid, not this owner. A foreign machine has no check here.
const alive = (row: Row): boolean => {
  if (row.boot !== BOOT) return false
  const info = processInfo(row.pid)
  if (info) {
    if (info.state === 'Z' || info.state === 'X' || info.state === 'x') return false
    if (row.started > 0 && info.started > 0 && row.started !== info.started) return false
    return true
  }
  return pidAlive(row.pid)
}

// A same-machine row is held while its owner lives and its acquisition marker exists. A
// foreign row stays held: this machine cannot check another machine's processes, and its
// marker may not even be on a filesystem this machine can see.
const held = (path: string, row: Row): boolean =>
  row.host !== MACHINE || (alive(row) && markerPresent(path, row.token))

export const lockOwner = (): { readonly host: string; readonly boot: string; readonly started: number } =>
  ({ host: MACHINE, boot: BOOT, started: OWN_START })

// The names this process currently holds, with the token of the exact acquisition and the
// caller's spelling. A release through a different spelling (a symlinked directory alias) is
// not the acquisition that took the lock and does not remove its row.
interface Holding { readonly token: string; readonly from: string }
const heldByProcess = new Map<string, Holding>()
const keyOf = (dir: string, name: string): string => `${lockPath(dir)}\0${name}`
const fromOf = (dir: string): string => resolve(dir)
const newToken = (): string => randomBytes(16).toString('hex')

export const acquireLock = (dir: string, name: string): Effect.Effect<boolean, Refusal> => io(() => {
  const path = lockPath(dir)
  const key = keyOf(dir, name)
  reconcile(dir, name, key)
  const db = store(dir)
  const token = newToken()
  try {
    ownMarker(path, token)
    const acquired = db.transaction((): boolean => {
      const row = db.query<Row, [string]>('SELECT pid, host, boot, started, token FROM project_lock WHERE name = ?').get(name)
      if (row) {
        const own = row.pid === process.pid && row.host === MACHINE && row.boot === BOOT &&
          (OWN_START === 0 || row.started === 0 || row.started === OWN_START)
        if (heldByProcess.has(key)) return false
        if (!own && held(path, row)) return false
        // A dead or released acquisition is replaced; its marker goes with it.
        dropMarkerQuietly(path, row.token)
      }
      db.query(`INSERT INTO project_lock (name, pid, host, boot, started, token, acquired)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET pid = excluded.pid, host = excluded.host, boot = excluded.boot,
          started = excluded.started, token = excluded.token, acquired = excluded.acquired`)
        .run(name, process.pid, MACHINE, BOOT, OWN_START, token, Date.now())
      return true
    }).immediate()
    if (acquired) heldByProcess.set(key, { token, from: fromOf(dir) })
    else dropMarkerQuietly(path, token)
    return acquired
  } catch (error) {
    dropMarkerQuietly(path, token)
    throw error
  } finally { db.close() }
})

// Only this acquisition's row: a name retaken by another acquisition (another token) is not
// ours to remove.
const removeOwn = (dir: string, name: string, token: string): void => {
  const db = store(dir)
  try {
    db.query('DELETE FROM project_lock WHERE name = ? AND token = ?').run(name, token)
  } finally { db.close() }
}

const RELEASE_ATTEMPTS = 3
const releaseFailed = (path: string, name: string, error: unknown): void => {
  const why = error instanceof Error ? error.message : String(error)
  process.stderr.write(`The lock ${name} at ${path} could not be released: ${why}\n`)
}

// A release that failed for good is remembered so a later acquire in the same process can
// finish it once the store answers again. The marker was already removed first, so another
// process may have reclaimed the vacant row by then; deleting by this exact token then finds
// nothing and the retry is done.
const unreleased = new Map<string, Holding>()
const reconcile = (dir: string, name: string, key: string): void => {
  const pending = unreleased.get(key)
  if (!pending) return
  try {
    dropMarker(lockPath(dir), pending.token)
    removeOwn(dir, name, pending.token)
    unreleased.delete(key)
  } catch { /* still failing; a vacant row is reclaimable by any process meanwhile */ }
}

// A release only removes this exact acquisition's row; a row taken over by another process is
// not ours. The marker goes first, so a row delete that cannot complete leaves a vacant scope
// instead of a live-looking owner. A busy or unwritable store is retried, and a release that
// still fails is reported; the next acquire reclaims the row, and another process may already
// have taken the vacant scope as soon as the store answered again.
export const releaseLock = (dir: string, name: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const path = lockPath(dir)
    const key = keyOf(dir, name)
    const holding = heldByProcess.get(key)
    if (!holding || holding.from !== fromOf(dir)) return Effect.void
    const attempt = (left: number): Effect.Effect<void> => Effect.gen(function* () {
      const removed = yield* Effect.result(Effect.try({
        try: () => {
          dropMarker(path, holding.token)
          removeOwn(dir, name, holding.token)
        },
        catch: (error) => error,
      }))
      if (Result.isSuccess(removed)) {
        heldByProcess.delete(key)
        unreleased.delete(key)
        return
      }
      if (left === 0) {
        heldByProcess.delete(key)
        unreleased.set(key, holding)
        releaseFailed(path, name, removed.failure)
        return
      }
      yield* Effect.sleep(`${10 * (RELEASE_ATTEMPTS - left + 1)} millis`)
      yield* attempt(left - 1)
    })
    return attempt(RELEASE_ATTEMPTS)
  })

// Wait for the lock, then hold it for the scope. Another live owner is waited out (the wait is
// interruptible); a dead one is replaced by the liveness check inside acquireLock.
export const waitForLock = (dir: string, name: string): Effect.Effect<void, Refusal, Scope.Scope> =>
  Effect.acquireRelease(Effect.gen(function* () {
    for (;;) {
      if (yield* acquireLock(dir, name)) return
      yield* Effect.sleep(25)
    }
  }), () => releaseLock(dir, name), { interruptible: true })
