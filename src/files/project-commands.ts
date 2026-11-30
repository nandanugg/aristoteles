import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { CommandOutcome } from '../domain/project/task.ts'
import { Rationale, refuse, type Refusal } from '../domain/project/values.ts'
import type { CommandCapture, CommandRecord } from '../services/project.ts'

const io = <A>(operation: () => A): Effect.Effect<A, Refusal> => Effect.try({
  try: operation,
  catch: () => refuse('Unavailable', Rationale.make('The command receipt could not be confirmed.')),
})
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(CommandOutcome), { onExcessProperty: 'error' })
const encode = Schema.encodeSync(Schema.fromJsonString(CommandOutcome))

// A receipt belongs to the journal: a rule keeps the same identity when the review basis,
// the guidance or its position among other rules changes. The outcome survives a restore
// because it lives in the journal's own database, not a workspace sidecar. A reserved
// receipt with no outcome is a command whose reply was lost; it is run again, not read as
// an unconfirmed state.
const identityOf = ({ reportedIn, slot, rule }: CommandRecord) =>
  createHash('sha256').update(JSON.stringify([reportedIn, slot, rule])).digest('hex')

const store = (database: URL, create: boolean): Database => {
  const db = new Database(fileURLToPath(database), { readonly: !create })
  db.exec('PRAGMA busy_timeout = 5000')
  if (create) db.exec(`CREATE TABLE IF NOT EXISTS project_command_capture (
    project TEXT NOT NULL,
    identity TEXT NOT NULL,
    outcome TEXT,
    PRIMARY KEY (project, identity)
  )`)
  return db
}

export const readCommandCapture = (directory: string, receipt: CommandRecord): Effect.Effect<CommandCapture, Refusal> => io(() => {
  const db = store(receipt.database, false)
  try {
    const row = db.query<{ outcome: string | null }, [string, string]>(
      'SELECT outcome FROM project_command_capture WHERE project = ? AND identity = ?',
    ).get(directory, identityOf(receipt))
    // A reservation without an outcome is an issued command whose reply was lost. It is
    // not a distinct state: the command is simply run again.
    if (!row || row.outcome === null) return { _tag: 'NotStarted' }
    return { _tag: 'Captured', outcome: decode(row.outcome) }
  } catch (error) {
    // A journal written before any command ran has no receipt table yet; that is a clean start.
    if (error instanceof Error && /no such table/iu.test(error.message)) return { _tag: 'NotStarted' }
    throw error
  } finally { db.close() }
})

// The execution guard belongs to the runner that starts the command. Its open file
// description carries a kernel flock, so process death releases it; a second scheduler
// never starts the same receipt while a live runner holds it. It is separate from the
// durable receipt: a receipt with no outcome and no live guard is a lost reply to run again.
const GUARDS = '.work/command-runs'
const guardArea = (directory: string): string => {
  let path = resolve(directory)
  for (const part of GUARDS.split('/')) {
    path = join(path, part)
    try {
      if (!lstatSync(path).isDirectory()) throw new Error(`${path} is not a plain directory`)
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      try {
        mkdirSync(path, { mode: 0o700 })
      } catch (created) {
        // Another runner can create the area first; both then use the same lock file.
        if (!(created instanceof Error && 'code' in created && created.code === 'EEXIST')) throw created
      }
      if (!lstatSync(path).isDirectory()) throw new Error(`${path} is not a plain directory`)
    }
  }
  return path
}
const openGuard = (directory: string, identity: string): number | null => {
  const fd = openSync(join(guardArea(directory), identity + '.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
  const held = Bun.spawnSync(['flock', '-n', '-E', '75', '-x', '0'],
    { stdin: fd, stdout: 'ignore', stderr: 'ignore' })
  if (held.exitCode === 0) return fd
  closeSync(fd)
  if (held.exitCode === 75) return null
  throw new Error('The command run guard could not be acquired')
}
const closeGuard = (fd: number) => { try { closeSync(fd) } catch { /* already closed */ } }

export type CommandReservation =
  | { readonly _tag: 'Reserved'; readonly release: Effect.Effect<void> }
  | { readonly _tag: 'Exists' }

export const reserveCommandCapture = (directory: string, receipt: CommandRecord): Effect.Effect<CommandReservation, Refusal> => Effect.gen(function* () {
  const identity = identityOf(receipt)
  // Take the live guard before touching the durable receipt. A held guard is another
  // runner's execution, not a lost reply, and is never reused.
  const guard = yield* io(() => openGuard(directory, identity))
  if (guard === null) return { _tag: 'Exists' } as const
  const prepared = yield* Effect.result(io(() => {
    const db = store(receipt.database, true)
    try {
      db.query(
        'INSERT OR IGNORE INTO project_command_capture (project, identity, outcome) VALUES (?, ?, NULL)',
      ).run(directory, identity)
      // A capture may have landed between this runner's read and its guard. Under the
      // guard the receipt is authoritative; an outcome means there is nothing to run.
      return db.query<{ outcome: string | null }, [string, string]>(
        'SELECT outcome FROM project_command_capture WHERE project = ? AND identity = ?',
      ).get(directory, identity)?.outcome ?? null
    } finally { db.close() }
  }))
  if (Result.isFailure(prepared)) {
    closeGuard(guard)
    return yield* Effect.fail(prepared.failure)
  }
  if (prepared.success !== null) {
    closeGuard(guard)
    return { _tag: 'Exists' } as const
  }
  return {
    _tag: 'Reserved',
    // Drop an unstarted receipt (the basis was replaced) but keep a captured one; either
    // way the live guard is released for the next scheduler. A failed discard leaves a
    // receipt with no outcome, which is exactly the lost-reply case to run again.
    release: Effect.ensuring(
      releaseCommandCapture(directory, receipt).pipe(Effect.catch(() => Effect.void)),
      Effect.sync(() => closeGuard(guard)),
    ),
  }
})

export const saveCommandCapture = (directory: string, receipt: CommandRecord, outcome: CommandOutcome): Effect.Effect<void, Refusal> => io(() => {
  if (JSON.stringify(receipt.rule) !== JSON.stringify(outcome.rule)) throw new Error('The captured result must match the pinned command rule')
  const db = store(receipt.database, true)
  try {
    const identity = identityOf(receipt)
    const result = encode(outcome)
    const row = db.query<{ outcome: string | null }, [string, string]>(
      'SELECT outcome FROM project_command_capture WHERE project = ? AND identity = ?',
    ).get(directory, identity)
    if (!row) throw new Error('Missing command reservation')
    if (row.outcome !== null) {
      if (row.outcome !== result) throw new Error('A different command capture already exists')
      return
    }
    db.query(
      'UPDATE project_command_capture SET outcome = ? WHERE project = ? AND identity = ? AND outcome IS NULL',
    ).run(result, directory, identity)
  } finally { db.close() }
})

// A reservation whose basis was replaced before the command started is not an issuance:
// drop it so the replacement review does not wait on a command that never ran.
export const releaseCommandCapture = (directory: string, receipt: CommandRecord): Effect.Effect<void, Refusal> => io(() => {
  const db = store(receipt.database, true)
  try {
    db.query(
      'DELETE FROM project_command_capture WHERE project = ? AND identity = ? AND outcome IS NULL',
    ).run(directory, identityOf(receipt))
  } finally { db.close() }
})
