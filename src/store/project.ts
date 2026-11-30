import { Database } from 'bun:sqlite'
import { closeSync, existsSync, mkdirSync, openSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Effect, Result, Schema, type Scope } from 'effect'
import { StoredEvent } from '../domain/project/events.ts'
import { EventNumber, Rationale, ReadPosition, refuse, type Of, type Refusal } from '../domain/project/values.ts'
import { Env } from '../services/io.ts'
import type { Journal } from '../services/project.ts'
import { dbPath, legacyDbPath } from './path.ts'
import { PROJECT_APPLICATION, PROJECT_EVENTS, PROJECT_FORMAT } from './schema.ts'

const eventJson = Schema.fromJsonString(StoredEvent)
const decode = Schema.decodeUnknownSync(eventJson, { onExcessProperty: 'error' })
const encode = Schema.encodeSync(eventJson)
const origin = ReadPosition.make(0)
const defaultPath = (dir: string) => dbPath(dir, {})

class JournalError extends Error {
  constructor(readonly refusal: Refusal) {
    super(refusal.why)
  }
}

const foreign = () => new JournalError(refuse('InvalidInput', Rationale.make(
  `The file is not a format ${PROJECT_FORMAT} project journal. Choose a fresh database file.`,
)))
const damaged = () => new JournalError(refuse('InvalidInput', Rationale.make(
  'The project journal has an invalid event row or a missing number.',
)))
const sql = <A>(operation: () => A): Effect.Effect<A, Refusal> => Effect.try({
  try: operation,
  catch: (error) => {
    if (error instanceof JournalError) return error.refusal
    if (error instanceof Error && error.message.includes('not a database')) return foreign().refusal
    return refuse('Unavailable', Rationale.make('The project journal could not complete the SQLite operation.'))
  },
})

// A journal of ours at an older version, or a file that is not readable as this format at all.
// The old home store is looked at only to leave it alone: it is never opened for use.
type Found = 'Missing' | 'Current' | 'Old' | 'Foreign'
const found = (path: string): Found => {
  try {
    if (!existsSync(path) || statSync(path).size === 0) return 'Missing'
    const db = new Database(path, { readonly: true })
    try {
      const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
      const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
      if (application_id !== PROJECT_APPLICATION) return 'Foreign'
      if (user_version !== PROJECT_FORMAT) return 'Old'
      return db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name = 'project_event'").get()
        ? 'Current' : 'Foreign'
    } finally { db.close() }
  } catch { return 'Foreign' }
}

// One process tells the person once; a server opens the journal per request.
const reported = new Set<string>()
const notice = (path: string): void => {
  if (reported.has(path)) return
  reported.add(path)
  process.stderr.write(`${path} (old format, ignored)\n`)
}

// An explicitly configured store that is an older journal of ours is ignored rather than
// migrated; the project starts its fresh default journal. A foreign file is still refused
// when it is opened.
const journalPath = (dir: string, env: Readonly<Record<string, string | undefined>>): string => {
  const configured = dbPath(dir, env)
  if (configured !== defaultPath(dir) && found(configured) === 'Old') {
    notice(configured)
    return defaultPath(dir)
  }
  return configured
}

const createPrivate = (path: string): void => {
  try {
    closeSync(openSync(path, 'wx', 0o600))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
}

const prepare = (db: Database, mode: 'Read' | 'Write' | 'Create'): void => {
  const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
  const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
  const tables = db.query<{ name: string }, []>('SELECT name FROM sqlite_master').all()
  if (user_version === PROJECT_FORMAT && application_id === PROJECT_APPLICATION &&
      tables.some(({ name }) => name === 'project_event')) return
  if (mode !== 'Create' || user_version !== 0 || application_id !== 0 || tables.length !== 0) throw foreign()
  db.exec(PROJECT_EVENTS)
  db.exec(`PRAGMA application_id = ${PROJECT_APPLICATION}`)
  db.exec(`PRAGMA user_version = ${PROJECT_FORMAT}`)
}

const journal = (db: Database, directory: URL, database: URL): Journal => {
  const partition = directory.href
  const select = db.query<{ number: number; event: string }, [string, number]>(
    'SELECT number, event FROM project_event WHERE project = ? AND number > ? ORDER BY number',
  )
  const tail = db.query<{ number: number }, [string]>(
    'SELECT number FROM project_event WHERE project = ? ORDER BY number DESC LIMIT 1',
  )
  const insert = db.query('INSERT INTO project_event (project, number, event) VALUES (?, ?, ?)')
  const hasPosition = db.query('SELECT 1 FROM project_event WHERE project = ? AND number = ?')
  const eventsAfter = (after: Of<typeof ReadPosition>): readonly StoredEvent[] => {
    if (after > (tail.get(partition)?.number ?? 0)) {
      throw new JournalError(refuse('Stale', Rationale.make('The journal does not contain that read position.')))
    }
    if (after > 0 && !hasPosition.get(partition, after)) throw damaged()
    return select.all(partition, after).map((row, index) => {
      let event: StoredEvent
      try {
        event = decode(row.event)
      } catch {
        throw damaged()
      }
      if (event.number !== row.number || event.number !== after + index + 1) throw damaged()
      return event
    })
  }
  return {
    directory, database,
    eventsAfter: (after) => sql(() => db.transaction(() => eventsAfter(after))()),
    transact: (edit) => sql(() => db.transaction(() => {
      const events = eventsAfter(origin)
      const next = (events.at(-1)?.number ?? 0) + 1
      if (!Schema.is(EventNumber)(next)) throw damaged()
      const result = edit(events, next)
      if (Result.isFailure(result)) throw new JournalError(result.failure)
      const { event, following, state } = result.success
      const written = [event, ...following]
      if (state.read !== next + written.length - 1) throw damaged()
      for (const [index, row] of written.entries()) {
        if (row.number !== next + index || !Schema.is(StoredEvent)(row)) throw damaged()
        insert.run(partition, row.number, encode(row))
      }
      return result.success
    }).immediate()),
  }
}

const openJournal = (
  dir: string, project: URL, env: Readonly<Record<string, string | undefined>>, mode: 'Read' | 'Write' | 'Create',
): Effect.Effect<Journal, Refusal, Scope.Scope> => Effect.gen(function* () {
  const path = journalPath(dir, env)
  // The old home store holds nothing for this directory: report it when the project's own
  // default is in use, and leave it untouched.
  if (path === defaultPath(dir)) {
    const legacy = legacyDbPath(env)
    if (legacy !== path) {
      const old = found(legacy)
      if (old !== 'Current' && old !== 'Missing') notice(legacy)
    }
  }
  const db = yield* Effect.acquireRelease(sql(() => {
    if (mode !== 'Create' && !existsSync(path)) throw foreign()
    if (mode === 'Create') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
      createPrivate(path)
    }
    return new Database(path, { create: mode === 'Create', readonly: mode === 'Read' })
  }), (connection) => Effect.sync(() => connection.close()))
  yield* sql(() => {
    db.exec('PRAGMA busy_timeout = 5000')
    if (mode === 'Create') db.transaction(() => prepare(db, mode)).immediate()
    else prepare(db, mode)
  })
  return yield* sql(() => journal(db, project, pathToFileURL(path)))
})

export const openProjectJournal = (
  directory: URL, mode: 'Read' | 'Write' | 'Create',
): Effect.Effect<Journal, Refusal, Env | Scope.Scope> => Effect.gen(function* () {
  return yield* openJournal(fileURLToPath(directory), directory, (yield* Env).vars, mode)
})

// `work start` serves the page before the project is opened: create the project's journal at the
// current format with no project row, or open the current one when the project already exists.
export const openEmptyProjectJournal = (
  dir: string, env: Readonly<Record<string, string | undefined>>,
): Effect.Effect<Journal, Refusal, Scope.Scope> =>
  openJournal(dir, pathToFileURL(resolve(dir)), env, 'Create')
