import { Database } from 'bun:sqlite'
import { closeSync, constants, existsSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Effect, Result, Schema, type Scope } from 'effect'
import { StoredEvent } from '../domain/project/events.ts'
import { EventNumber, ProjectName, Rationale, ReadPosition, refuse, type Of, type Refusal } from '../domain/project/values.ts'
import { continuingBatch } from '../../core/state/project.ts'
import type { Journal } from '../services/project.ts'
import { dbPath, flatJournal, legacyDbPath, workArea, workRoot } from './path.ts'
import { guidancePath, openGuidanceStore } from './guidance.ts'
import type { GuidanceStore } from './guidance.ts'
import { PROJECT_APPLICATION, PROJECT_EVENTS, PROJECT_FORMAT } from './schema.ts'

const eventJson = Schema.fromJsonString(StoredEvent)
const decode = Schema.decodeUnknownSync(eventJson, { onExcessProperty: 'error' })
const encode = Schema.encodeSync(eventJson)
const zero = ReadPosition.make(0)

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
const newer = (path: string) => new JournalError(refuse('InvalidInput', Rationale.make(
  `${path} is from a newer aristoteles than this one (format ${PROJECT_FORMAT}). Update aristoteles and open it again.`,
)))
const symbolic = (path: string) => new JournalError(refuse('InvalidInput', Rationale.make(
  `${path} is a symbolic link. The project journal must be a plain file.`,
)))
const plain = (path: string) => new JournalError(refuse('InvalidInput', Rationale.make(
  `${path} is not a plain file. The project journal must be a regular file.`,
)))
const plainArea = (path: string) => new JournalError(refuse('InvalidInput', Rationale.make(
  `${path} is not a plain directory. The project's .work area must be a real directory.`,
)))
const flatLayout = (path: string) => new JournalError(refuse('InvalidInput', Rationale.make(
  `${path} is the old flat work layout. Start fresh with \`work session start --project=<name>\`.`,
)))
// The default path has nowhere fresh to fall back to: the old file itself blocks the project.
const oldDefault = (path: string) => new JournalError(refuse('InvalidInput', Rationale.make(
  `${path} is an old format journal and cannot be opened. It was left unchanged; move it away to create a fresh project journal.`,
)))
const sql = <A>(operation: () => A): Effect.Effect<A, Refusal> => Effect.try({
  try: operation,
  catch: (error) => {
    if (error instanceof JournalError) return error.refusal
    if (error instanceof Error && error.message.includes('not a database')) return foreign().refusal
    return refuse('Unavailable', Rationale.make('The project journal could not complete the SQLite operation.'))
  },
})

const unreadableError = (error: unknown): boolean => error instanceof Error && (
  ('code' in error && (error.code === 'SQLITE_CANTOPEN' || error.code === 'EACCES' || error.code === 'EPERM')) ||
  /unable to open database file/iu.test(error.message)
)

// A journal of ours at another version, a file that cannot be read as this format at all, or a
// planted link. The old home store is looked at only to report it and leave it alone: it is never
// opened for use.
type Found = 'Missing' | 'Current' | 'Old' | 'Newer' | 'Unreadable' | 'Foreign' | 'Symlink'
const found = (path: string): Found => {
  let stats
  try {
    stats = lstatSync(path)
  } catch { return 'Missing' }
  if (stats.isSymbolicLink()) return 'Symlink'
  if (!stats.isFile()) return 'Foreign'
  if (stats.size === 0) return 'Missing'
  try {
    const db = new Database(path, { readonly: true })
    try {
      // Classification also runs while the page is answering: wait out a writer's commit
      // instead of calling a current journal foreign.
      db.exec('PRAGMA busy_timeout = 5000')
      const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
      const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
      if (application_id !== PROJECT_APPLICATION) return 'Foreign'
      if (user_version < PROJECT_FORMAT) return 'Old'
      if (user_version > PROJECT_FORMAT) return 'Newer'
      return db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name = 'project_event'").get()
        ? 'Current' : 'Foreign'
    } finally { db.close() }
  } catch (error) {
    return unreadableError(error) ? 'Unreadable' : 'Foreign'
  }
}

// One process tells the person once; a server opens the journal per request.
const reported = new Set<string>()
const notice = (key: string, line: string): void => {
  if (reported.has(key)) return
  reported.add(key)
  process.stderr.write(`${line}\n`)
}
const ignored = (path: string): void => notice(`ignored:${path}`, `${path} (old format, ignored)`)

type Choice =
  | { readonly _tag: 'Open'; readonly path: string }
  | { readonly _tag: 'Refuse'; readonly refusal: Refusal }

// One folder may hold several named projects, so a journal is chosen by its project name. The
// flat `.work/journal.db` of the one-project layout has no name to bind to and is refused with
// the command that starts a named area. A newer journal is refused (falling back would silently
// split a team journal), and so is a planted link. A foreign file is refused when it is opened.
const choose = (dir: string, name: ProjectName): Choice => {
  const flat = flatJournal(dir)
  if (found(flat) !== 'Missing') return { _tag: 'Refuse', refusal: flatLayout(flat).refusal }
  const path = dbPath(dir, name)
  const state = found(path)
  if (state === 'Old' || state === 'Unreadable') {
    ignored(path)
    return { _tag: 'Refuse', refusal: oldDefault(path).refusal }
  }
  if (state === 'Newer') return { _tag: 'Refuse', refusal: newer(path).refusal }
  if (state === 'Symlink') return { _tag: 'Refuse', refusal: symbolic(path).refusal }
  return { _tag: 'Open', path }
}

// Plain `work` opens onboarding only when the journal is absent or current but not opened yet.
// A journal of an older or unreadable format is refused with its own reason, so the person is
// not told that the folder has no project while an old file sits at the project path.
export const projectJournalMissing = (
  dir: string, name: ProjectName,
): boolean => {
  try {
    const choice = choose(dir, name)
    return choice._tag === 'Open' && found(choice.path) === 'Missing'
  } catch { return false }
}

const plainParent = (path: string): void => {
  const parent = dirname(path)
  try {
    mkdirSync(parent, { recursive: true, mode: 0o700 })
  } catch (error) {
    if (error instanceof Error && 'code' in error && (error.code === 'EEXIST' || error.code === 'ENOTDIR')) {
      throw plainArea(parent)
    }
    throw error
  }
  if (!lstatSync(parent).isDirectory()) throw plainArea(parent)
}

const createPrivate = (path: string): void => {
  try {
    closeSync(openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  }
  const stats = lstatSync(path)
  if (stats.isSymbolicLink()) throw symbolic(path)
  if (!stats.isFile()) throw plain(path)
}

const probe = (path: string, readonly: boolean): void => {
  try {
    closeSync(openSync(path, (readonly ? constants.O_RDONLY : constants.O_RDWR) | constants.O_NOFOLLOW))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP') throw symbolic(path)
    throw error
  }
}

const connection = (path: string, mode: 'Read' | 'Write' | 'Create'): Database => {
  if (mode === 'Create') {
    plainParent(path)
    createPrivate(path)
  } else {
    if (!existsSync(path)) throw foreign()
    const stats = lstatSync(path)
    if (stats.isSymbolicLink()) throw symbolic(path)
    if (!stats.isFile()) throw plain(path)
    probe(path, mode === 'Read')
  }
  return new Database(path, { create: mode === 'Create', readonly: mode === 'Read' })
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

export const journalGuidance = (journal: Journal): GuidanceStore => journal.guidance

const journal = (
  db: Database, directory: URL, database: URL, name: ProjectName, guidance: GuidanceStore,
): Journal => {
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
    const events = select.all(partition, after).map((row) => {
      let event: StoredEvent
      try {
        event = decode(row.event)
      } catch {
        throw damaged()
      }
      if (event.number !== row.number) throw damaged()
      return event
    })
    const continued = continuingBatch(after, events)
    if (Result.isFailure(continued)) throw damaged()
    return continued.success
  }
  return {
    directory, database, name, guidance,
    eventsAfter: (after) => sql(() => db.transaction(() => eventsAfter(after))()),
    transact: (edit) => sql(() => db.transaction(() => {
      const events = eventsAfter(zero)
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

// A current-format store from the old home location holds this project's history. It is never
// used, but starting a fresh empty journal without saying so would hide the owner's project.
const legacyHolds = (path: string, project: string): boolean => {
  try {
    const db = new Database(path, { readonly: true })
    try {
      return db.query<{ present: number }, [string]>(
        'SELECT 1 AS present FROM project_event WHERE project = ? LIMIT 1',
      ).get(project) !== null
    } finally { db.close() }
  } catch { return false }
}

// A symlinked work root or project area would carry every write somewhere else; both must be
// real directories before a journal is chosen or created.
const plainRoots = (dir: string, name: ProjectName): void => {
  for (const at of [workRoot(dir), workArea(dir, name)]) {
    let found
    try { found = lstatSync(at) } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    if (found.isSymbolicLink() || !found.isDirectory()) throw plainArea(at)
  }
}

const openJournal = (
  dir: string, name: ProjectName, project: URL, env: Readonly<Record<string, string | undefined>>, mode: 'Read' | 'Write' | 'Create',
): Effect.Effect<Journal, Refusal, Scope.Scope> => Effect.gen(function* () {
  yield* sql(() => plainRoots(dir, name))
  const choice = choose(dir, name)
  if (choice._tag === 'Refuse') return yield* Effect.fail(choice.refusal)
  const path = choice.path
  // The old home store is never used. Report it when the project's own journal is in use and it
  // holds this project's history, so an upgrade does not start empty by surprise; leave it alone.
  const legacy = legacyDbPath(env)
  const state = found(legacy)
  if (state === 'Current') {
    if (legacyHolds(legacy, project.href)) {
      notice(`legacy:${legacy}`, `${legacy} (current format, not used; the journal is now ${path})`)
    }
  } else if (state !== 'Missing') {
    ignored(legacy)
  }
  const db = yield* Effect.acquireRelease(
    sql(() => connection(path, mode)),
    (connection) => Effect.sync(() => connection.close()),
  )
  // The journal's own format is checked before its guidance store: an old or foreign journal
  // names that problem, not a store it would never read.
  yield* sql(() => {
    db.exec('PRAGMA busy_timeout = 5000')
    if (mode === 'Create') db.transaction(() => prepare(db, mode)).immediate()
    else prepare(db, mode)
  })
  // The journal carries the shared store it belongs to. A missing store is refused, never
  // read as empty: guidance in force would silently disappear.
  const storePath = guidancePath(dir)
  if (!existsSync(storePath) && mode !== 'Create')
    return yield* Effect.fail(refuse('InvalidInput', Rationale.make(
      `${storePath} does not exist. Start the project with \`work session start --project=${name}\` to create its shared guidance store.`)))
  const guidance = yield* openGuidanceStore(dir,
    mode === 'Create' ? (existsSync(storePath) ? 'Write' : 'Create') : mode === 'Read' ? 'Read' : 'Write')
  return yield* sql(() => journal(db, project, pathToFileURL(path), name, guidance))
})

export const openProjectJournal = (
  directory: URL, name: ProjectName, mode: 'Read' | 'Write' | 'Create',
  env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<Journal, Refusal, Scope.Scope> =>
  openJournal(fileURLToPath(directory), name, directory, env, mode)

// `work start` serves the page before the project is opened: create the project's journal at the
// current format with no project row, or open the current one when the project already exists.
export const openEmptyProjectJournal = (
  dir: string, name: ProjectName, env: Readonly<Record<string, string | undefined>> = process.env,
): Effect.Effect<Journal, Refusal, Scope.Scope> =>
  openJournal(dir, name, pathToFileURL(resolve(dir)), env, 'Create')
