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
}
const COLUMNS = 'pid, host, boot, started, observation, observationStarted'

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

// A lock store written before the owner or observation columns existed cannot be checked for a
// reused pid, a reboot or a live observation, so its rows are reset once instead of being
// trusted: locks are ephemeral, and only the current format is read.
const prepare = (db: Database): void => {
  db.exec(LOCK)
  const columns = db.query<{ name: string }, []>('PRAGMA table_info(project_lock)').all().map(({ name }) => name)
  if (!['boot', 'started', 'observation', 'observationStarted'].every((column) => columns.includes(column))) {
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

const held = (row: Row): boolean => row.host !== MACHINE || alive(row) || observing(row)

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
      const row = db.query<Row, [string]>(`SELECT ${COLUMNS} FROM project_lock WHERE name = ?`).get(name)
      if (row) {
        if (heldByProcess.has(key)) return false
        // The observation group outlives a dead controller and is not this process's to take.
        if (observing(row)) return false
        if (!ownRow(row) && held(row)) return false
      }
      db.query(`INSERT INTO project_lock (name, pid, host, boot, started, observation, observationStarted, acquired)
        VALUES (?, ?, ?, ?, ?, 0, 0, ?)
        ON CONFLICT(name) DO UPDATE SET pid = excluded.pid, host = excluded.host, boot = excluded.boot,
          started = excluded.started, observation = excluded.observation,
          observationStarted = excluded.observationStarted, acquired = excluded.acquired`)
        .run(name, process.pid, MACHINE, BOOT, OWN_START, Date.now())
      return true
    }).immediate()
    if (acquired) heldByProcess.add(key)
    return acquired
  } finally { db.close() }
})

// A live controller starts the external command in a session of its own and records that
// group on the guard before the command may write. From then on the guard belongs to the whole
// observation, not only to the process that started it. A pid that does not lead its own group
// is refused, so an unrelated process group can never hold the row.
export const attachObservation = (dir: string, name: string, pid: number): Effect.Effect<boolean, Refusal> => io(() => {
  const info = processInfo(pid)
  // Without procfs the group itself is still the check; a published session leader is trusted
  // only while that group exists.
  if (info ? info.group !== pid : !groupAlive(pid)) return false
  const started = info?.started ?? 0
  const db = store(dir)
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
const removeOwn = (dir: string, name: string): Removal => {
  const db = store(dir)
  try {
    return db.transaction((): Removal => {
      const row = db.query<Row, [string]>(`SELECT ${COLUMNS} FROM project_lock WHERE name = ?`).get(name)
      if (!row || !ownRow(row)) return 'Other'
      // Never drop the row while a process of its observation group can still write.
      if (observing(row)) return 'Observing'
      db.query('DELETE FROM project_lock WHERE name = ? AND pid = ? AND host = ? AND boot = ?')
        .run(name, process.pid, MACHINE, BOOT)
      return 'Removed'
    }).immediate()
  } finally { db.close() }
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
export const releaseLock = (dir: string, name: string): Effect.Effect<void> =>
  Effect.suspend(() => {
    const key = keyOf(dir, name)
    if (!heldByProcess.has(key)) return Effect.void
    const attempt = (left: number, waited: number): Effect.Effect<void> => Effect.gen(function* () {
      const removed = yield* Effect.result(Effect.try({
        try: () => removeOwn(dir, name),
        catch: (error) => error,
      }))
      if (Result.isFailure(removed)) {
        if (left === 0) {
          heldByProcess.delete(key)
          releaseFailed(lockPath(dir), name, removed.failure)
          return
        }
        yield* Effect.sleep(`${10 * (RELEASE_ATTEMPTS - left + 1)} millis`)
        return yield* attempt(left - 1, waited)
      }
      if (removed.success !== 'Observing') {
        heldByProcess.delete(key)
        return
      }
      if (waited >= OBSERVATION_WAIT) {
        // The row stays and keeps the guard by its observation group. Forgetting the name here
        // is safe: the next acquire of this process sees its own row, and the observation check
        // still refuses it while that group lives.
        heldByProcess.delete(key)
        releaseFailed(lockPath(dir), name, new Error('the command observation is still running'))
        return
      }
      yield* Effect.sleep('10 millis')
      return yield* attempt(left, waited + 10)
    })
    return attempt(RELEASE_ATTEMPTS, 0)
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
