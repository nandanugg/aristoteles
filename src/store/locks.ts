// The project's private lock store. A lock is one row in .work/locks.db naming the process that
// owns it: the machine, its boot and the process start time, so a waiter can tell a dead owner
// (gone, a zombie, or a reused pid) from a live one without trusting a bare pid. The row is
// acquired inside an immediate transaction and released by the effect that acquired it.
import { Database } from 'bun:sqlite'
import { randomBytes } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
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
  acquired INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`
interface Row {
  readonly pid: number
  readonly host: string
  readonly boot: string
  readonly started: number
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

// A lock store written before the owner columns existed cannot be checked for a reused pid or a
// reboot, so its rows are reset once instead of being trusted forever.
const prepare = (db: Database): void => {
  db.exec(LOCK)
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(project_lock)').all().map(({ name }) => name)
  if (!columns.includes('boot') || !columns.includes('started')) {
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

const held = (row: Row): boolean => row.host !== MACHINE || alive(row)

export const lockOwner = (): { readonly host: string; readonly boot: string; readonly started: number } =>
  ({ host: MACHINE, boot: BOOT, started: OWN_START })

// The names this process currently holds. A failed release leaves its own row behind; the next
// acquire reclaims it, but never while an in-process effect still owns the name.
const heldByProcess = new Set<string>()
const keyOf = (dir: string, name: string): string => `${lockPath(dir)}\0${name}`

export const acquireLock = (dir: string, name: string): Effect.Effect<boolean, Refusal> => io(() => {
  const key = keyOf(dir, name)
  const db = store(dir)
  try {
    const acquired = db.transaction((): boolean => {
      const row = db.query<Row, [string]>('SELECT pid, host, boot, started FROM project_lock WHERE name = ?').get(name)
      if (row) {
        const own = row.pid === process.pid && row.host === MACHINE && row.boot === BOOT &&
          (OWN_START === 0 || row.started === 0 || row.started === OWN_START)
        if (heldByProcess.has(key)) return false
        if (!own && held(row)) return false
      }
      db.query(`INSERT INTO project_lock (name, pid, host, boot, started, acquired) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET pid = excluded.pid, host = excluded.host, boot = excluded.boot,
          started = excluded.started, acquired = excluded.acquired`)
        .run(name, process.pid, MACHINE, BOOT, OWN_START, Date.now())
      return true
    }).immediate()
    if (acquired) heldByProcess.add(key)
    return acquired
  } finally { db.close() }
})

const removeOwn = (dir: string, name: string): void => {
  const db = store(dir)
  try {
    db.query('DELETE FROM project_lock WHERE name = ? AND pid = ? AND host = ? AND boot = ?')
      .run(name, process.pid, MACHINE, BOOT)
  } finally { db.close() }
}

const RELEASE_ATTEMPTS = 3
const releaseFailed = (path: string, name: string, error: unknown): void => {
  const why = error instanceof Error ? error.message : String(error)
  process.stderr.write(`The lock ${name} at ${path} could not be released: ${why}\n`)
}

// A release only removes this process's own row; a row taken over by another process is not ours.
// A busy or unwritable store is retried, and a release that still fails is reported: the row is
// then reclaimed by the next acquire of this process instead of blocking it forever.
export const releaseLock = (dir: string, name: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const key = keyOf(dir, name)
    if (!heldByProcess.has(key)) return Effect.void
    const attempt = (left: number): Effect.Effect<void> => Effect.gen(function* () {
      const removed = yield* Effect.result(Effect.try({
        try: () => removeOwn(dir, name),
        catch: (error) => error,
      }))
      if (Result.isSuccess(removed)) {
        heldByProcess.delete(key)
        return
      }
      if (left === 0) {
        heldByProcess.delete(key)
        releaseFailed(lockPath(dir), name, removed.failure)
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
