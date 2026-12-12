// The project's private lock store. A lock is one row in the project area's locks.db naming the
// process that owns it: the machine, its boot and the process start time, so a waiter can tell a
// dead owner (gone, a zombie, or a reused pid) from a live one without trusting a bare pid. The
// row is acquired inside an immediate transaction and released by the effect that acquired it.
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema, type Scope } from 'effect'
import { Rationale, Refusal, refuse } from '../domain/project/values.ts'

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

interface ProcessInfo { readonly state: string; readonly started: number; readonly group: number }
const processInfo = (pid: number): ProcessInfo | null => {
  let stats: string
  try { stats = readFileSync(`/proc/${pid}/stat`, 'utf8') } catch { return null }
  const close = stats.lastIndexOf(')')
  if (close < 0) return null
  const fields = stats.slice(close + 2).trim().split(/\s+/u)
  const started = Number(fields[19])
  const group = Number(fields[2])
  return {
    state: fields[0] ?? '',
    started: Number.isSafeInteger(started) ? started : 0,
    group: Number.isSafeInteger(group) ? group : 0,
  }
}
const OWN_START = processInfo(process.pid)?.started ?? 0

const LOCK = `CREATE TABLE IF NOT EXISTS project_lock (
  name TEXT NOT NULL PRIMARY KEY,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  boot TEXT NOT NULL DEFAULT '',
  started INTEGER NOT NULL DEFAULT 0,
  observation INTEGER NOT NULL DEFAULT 0,
  observationStarted INTEGER NOT NULL DEFAULT 0,
  token TEXT NOT NULL,
  acquired INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`
interface Row {
  readonly pid: number
  readonly host: string
  readonly boot: string
  readonly started: number
  readonly observation: number
  readonly observationStarted: number
  readonly token: string
}
const COLUMNS = 'pid, host, boot, started, observation, observationStarted, token'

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
// whose token names no marker is a released scope: the marker is removed before the row, so a
// row delete that failed while the store was unwritable can still be reclaimed.
const markerArea = (path: string): string => join(dirname(path), 'lock-owners')
const markerPath = (path: string, token: string): string => join(markerArea(path), token)
const ownMarker = (path: string, token: string): void => {
  const area = markerArea(path)
  try {
    mkdirSync(area, { recursive: true, mode: 0o700 })
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTDIR'))) throw error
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
  try { lstatSync(markerPath(path, token)); return true } catch { return false }
}

// A lock store written before the owner or observation columns existed cannot be checked for a
// reused pid, a reboot or a live observation, so its rows are reset once instead of being
// trusted: locks are ephemeral, and only the current format is read.
const prepare = (db: Database): void => {
  db.exec(LOCK)
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(project_lock)').all().map(({ name }) => name)
  if (!['boot', 'started', 'observation', 'observationStarted', 'token'].every((column) => columns.includes(column))) {
    db.exec('DROP TABLE project_lock;')
    db.exec(LOCK)
  }
}

const store = (path: string): Database => {
  const area = dirname(path)
  // The work root and the project's area are both real directories; a symlinked root would
  // move every project's lock store outside the checkout.
  for (const at of [dirname(area), area]) {
    try {
      mkdirSync(at, { recursive: true, mode: 0o700 })
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTDIR')) {
        throw plainArea(at)
      }
      throw error
    }
    const found = lstatSync(at)
    if (!found.isDirectory() || found.isSymbolicLink()) throw plainArea(at)
  }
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

// A process group exists while the kernel accepts a signal for it. The group id is itself held
// by the group, so it cannot be reused while one of its processes can still write.
const groupAlive = (group: number): boolean => {
  if (group <= 1) return false
  try {
    process.kill(-group, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

// A command observation has a lifetime of its own: the shell that runs it is a session leader,
// so it survives the controller that started it. The guard therefore stays held while any
// process of the recorded observation group is alive, even after the controller died. The
// recorded start time rejects a reused leader pid; a group whose leader exited but which still
// has a member keeps the guard.
const observing = (row: Row): boolean => {
  if (row.boot !== BOOT) return false
  if (!groupAlive(row.observation)) return false
  const info = processInfo(row.observation)
  if (info && row.observationStarted > 0 && info.started > 0 && info.started !== row.observationStarted) return false
  return true
}

const ownRow = (row: Row): boolean => row.pid === process.pid && row.host === MACHINE && row.boot === BOOT &&
  (OWN_START === 0 || row.started === 0 || row.started === OWN_START)

const held = (path: string, row: Row): boolean =>
  row.host !== MACHINE || observing(row) || (alive(row) && markerPresent(path, row.token))

export const lockOwner = (): { readonly host: string; readonly boot: string; readonly started: number } =>
  ({ host: MACHINE, boot: BOOT, started: OWN_START })

// The names this process currently holds, with the token of the exact acquisition and the
// caller's spelling. A release through a different spelling (a symlinked directory alias) is
// not the acquisition that took the lock and does not remove its row.
interface Holding { readonly token: string; readonly from: string }
const heldByProcess = new Map<string, Holding>()
const keyOf = (path: string, name: string): string => `${path}\0${name}`
// The caller's spelling of the project folder. A release through a symlinked alias is not the
// acquisition that took the lock, even though both names reach the same store.
const fromOf = (path: string, from?: string): string => resolve(from ?? dirname(dirname(dirname(path))))
const newToken = (): string => randomBytes(16).toString('hex')

export const acquireLock = (path: string, name: string, from?: string): Effect.Effect<boolean, Refusal> => io(() => {
  const key = keyOf(path, name)
  reconcile(path, name, key)
  const db = store(path)
  const token = newToken()
  try {
    ownMarker(path, token)
    const acquired = db.transaction((): boolean => {
      const row = db.query<Row, [string]>(`SELECT ${COLUMNS} FROM project_lock WHERE name = ?`).get(name)
      if (row) {
        if (heldByProcess.has(key)) return false
        // The observation group outlives a dead controller and is not this process's to take.
        if (observing(row)) return false
        if (!ownRow(row) && held(path, row)) return false
        // A dead or released acquisition is replaced; its marker goes with it.
        dropMarkerQuietly(path, row.token)
      }
      db.query(`INSERT INTO project_lock (name, pid, host, boot, started, observation, observationStarted, token, acquired)
        VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)
        ON CONFLICT(name) DO UPDATE SET pid = excluded.pid, host = excluded.host, boot = excluded.boot,
          started = excluded.started, observation = excluded.observation,
          observationStarted = excluded.observationStarted, token = excluded.token, acquired = excluded.acquired`)
        .run(name, process.pid, MACHINE, BOOT, OWN_START, token, Date.now())
      return true
    }).immediate()
    if (acquired) heldByProcess.set(key, { token, from: fromOf(path, from) })
    else dropMarkerQuietly(path, token)
    return acquired
  } catch (error) {
    dropMarkerQuietly(path, token)
    throw error
  } finally { db.close() }
})

// A live controller starts the external command in a session of its own and records that
// group on the guard before the command may write. From then on the guard belongs to the whole
// observation, not only to the process that started it. A pid that does not lead its own group
// is refused, so an unrelated process group can never hold the row.
export const attachObservation = (path: string, name: string, pid: number): Effect.Effect<boolean, Refusal> => io(() => {
  const info = processInfo(pid)
  // Without procfs the group itself is still the check; a published session leader is trusted
  // only while that group exists.
  if (info ? info.group !== pid : !groupAlive(pid)) return false
  const started = info?.started ?? 0
  const db = store(path)
  try {
    return db.transaction((): boolean => {
      const row = db.query<Row, [string]>(`SELECT ${COLUMNS} FROM project_lock WHERE name = ?`).get(name)
      if (!row || !ownRow(row) || observing(row)) return false
      db.query(`UPDATE project_lock SET observation = ?, observationStarted = ?
        WHERE name = ? AND pid = ? AND host = ? AND boot = ?`)
        .run(pid, started, name, process.pid, MACHINE, BOOT)
      return true
    }).immediate()
  } finally { db.close() }
})

type Removal = 'Removed' | 'Observing' | 'Other'
// Only this acquisition's row: a name retaken by another acquisition (another token) is not
// ours to remove.
const removeOwn = (path: string, name: string, token: string): Removal => {
  const db = store(path)
  try {
    return db.transaction((): Removal => {
      const row = db.query<Row, [string, string]>(`SELECT ${COLUMNS} FROM project_lock WHERE name = ? AND token = ?`).get(name, token)
      if (!row) return 'Other'
      // Never drop the row while a process of its observation group can still write.
      if (observing(row)) return 'Observing'
      db.query('DELETE FROM project_lock WHERE name = ? AND token = ?').run(name, token)
      return 'Removed'
    }).immediate()
  } finally { db.close() }
}

// A release that failed for good is remembered so a later acquire in the same process can
// finish it once the store answers again. The marker was already removed first, so another
// process may have reclaimed the vacant row by then; deleting by this exact token then finds
// nothing and the retry is done.
const unreleased = new Map<string, Holding>()
const reconcile = (path: string, name: string, key: string): void => {
  const pending = unreleased.get(key)
  if (!pending) return
  try {
    dropMarker(path, pending.token)
    removeOwn(path, name, pending.token)
    unreleased.delete(key)
  } catch { /* still failing; a vacant row is reclaimable by any process meanwhile */ }
}

const RELEASE_ATTEMPTS = 3
const OBSERVATION_WAIT = 5000
const releaseFailed = (path: string, name: string, error: unknown): void => {
  const why = error instanceof Error ? error.message : String(error)
  process.stderr.write(`The lock ${name} at ${path} could not be released: ${why}\n`)
}

// A release only removes this process's own row; a row taken over by another process is not ours.
// A busy or unwritable store is retried, and a release that still fails is reported: the row is
// then reclaimed by the next acquire of this process instead of blocking it forever. A row whose
// observation group still lives is not released at all: it is waited out, and if the group
// outlives the wait the row is left behind for the observation's own death to free.
export const releaseLock = (path: string, name: string, from?: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const key = keyOf(path, name)
    const holding = heldByProcess.get(key)
    if (!holding || holding.from !== fromOf(path, from)) return Effect.void
    // A deleted work area has no store and no row to release; recreating the folder here would
    // undo the delete.
    if (!existsSync(path)) { heldByProcess.delete(key); return Effect.void }
    const attempt = (left: number, waited: number): Effect.Effect<void> => Effect.gen(function* () {
      const removed = yield* Effect.result(Effect.try({
        try: () => {
          dropMarker(path, holding.token)
          return removeOwn(path, name, holding.token)
        },
        catch: (error) => error,
      }))
      if (Result.isFailure(removed)) {
        if (left === 0) {
          heldByProcess.delete(key)
          unreleased.set(key, holding)
          releaseFailed(path, name, removed.failure)
          return
        }
        yield* Effect.sleep(`${10 * (RELEASE_ATTEMPTS - left + 1)} millis`)
        return yield* attempt(left - 1, waited)
      }
      if (removed.success !== 'Observing') {
        heldByProcess.delete(key)
        unreleased.delete(key)
        return
      }
      if (waited >= OBSERVATION_WAIT) {
        // The row stays and keeps the guard by its observation group. Forgetting the name here
        // is safe: the next acquire of this process sees its own row, and the observation check
        // still refuses it while that group lives.
        heldByProcess.delete(key)
        releaseFailed(path, name, new Error('the command observation is still running'))
        return
      }
      yield* Effect.sleep('10 millis')
      return yield* attempt(left, waited + 10)
    })
    return attempt(RELEASE_ATTEMPTS, 0)
  })

// Wait for the lock, then hold it for the scope. Another live owner is waited out (the wait is
// interruptible); a dead one is replaced by the liveness check inside acquireLock.
export const waitForLock = (path: string, name: string, from?: string): Effect.Effect<void, Refusal, Scope.Scope> =>
  Effect.acquireRelease(Effect.gen(function* () {
    for (;;) {
      if (yield* acquireLock(path, name, from)) return
      yield* Effect.sleep(25)
    }
  }), () => releaseLock(path, name, from), { interruptible: true })
