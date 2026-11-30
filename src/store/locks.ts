// The project's private lock store. A lock is one row in .work/locks.db naming the process that
// owns it; the row is acquired inside an immediate transaction and released by the effect that
// acquired it. A waiter on the same host treats a row whose process is gone (process.kill(pid, 0)
// says so) as free, so a runner that dies without a finalizer never keeps the project locked.
import { Database } from 'bun:sqlite'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { Effect, type Scope } from 'effect'
import { Rationale, refuse, type Refusal } from '../domain/project/values.ts'
import { lockPath } from './path.ts'

const HOST = hostname()
const LOCK = `CREATE TABLE IF NOT EXISTS project_lock (
  name TEXT NOT NULL PRIMARY KEY,
  pid INTEGER NOT NULL,
  host TEXT NOT NULL,
  acquired INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
`
interface Row { readonly pid: number; readonly host: string }

const failure = () => refuse('Unavailable', Rationale.make('The project lock store could not be read.'))
const io = <A>(operation: () => A): Effect.Effect<A, Refusal> => Effect.try({ try: operation, catch: failure })

const store = (dir: string): Database => {
  const path = lockPath(dir)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const fd = openSync(path, 'a', 0o600)
  closeSync(fd)
  const db = new Database(path)
  db.exec('PRAGMA busy_timeout = 5000')
  return db
}

// The owner is alive when a signal can be addressed to it. A foreign host has no liveness
// check here; its row stays taken.
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}

export const acquireLock = (dir: string, name: string): Effect.Effect<boolean, Refusal> => io(() => {
  const db = store(dir)
  try {
    return db.transaction((): boolean => {
      db.exec(LOCK)
      const row = db.query<Row, [string]>('SELECT pid, host FROM project_lock WHERE name = ?').get(name)
      if (row && (row.host !== HOST || alive(row.pid))) return false
      db.query(`INSERT INTO project_lock (name, pid, host, acquired) VALUES (?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET pid = excluded.pid, host = excluded.host, acquired = excluded.acquired`)
        .run(name, process.pid, HOST, Date.now())
      return true
    }).immediate()
  } finally { db.close() }
})

// A release only removes this process's own row; a row taken over by another process is not ours.
export const releaseLock = (dir: string, name: string): Effect.Effect<void> => Effect.sync(() => {
  try {
    const db = store(dir)
    try {
      db.query('DELETE FROM project_lock WHERE name = ? AND pid = ? AND host = ?').run(name, process.pid, HOST)
    } finally { db.close() }
  } catch {
    // A store that cannot be opened holds no row of this process.
  }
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
