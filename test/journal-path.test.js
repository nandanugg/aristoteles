import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect } from 'effect'
import { ProjectName } from '../src/domain/project/values.ts'
import { dbPath, legacyDbPath } from '../src/store/path.ts'
import { openEmptyProjectJournal, openProjectJournal } from '../src/store/project.ts'
import { PROJECT_APPLICATION, PROJECT_EVENTS, PROJECT_FORMAT } from '../src/store/schema.ts'

const root = resolve(import.meta.dir, '..')
const folder = () => mkdtempSync(join(tmpdir(), 'journal-path-'))
const name = ProjectName.make('test')
const rootUser = typeof process.getuid === 'function' && process.getuid() === 0
const query = (path, read) => {
  const db = new Database(path, { readonly: true })
  try { return read(db) } finally { db.close() }
}
const version = (path) => query(path, (db) => db.query('PRAGMA user_version').get()).user_version
const application = (path) => query(path, (db) => db.query('PRAGMA application_id').get()).application_id

// Writes an older journal of this application: the row shape may differ, the identity may not.
const oldJournal = (path) => {
  mkdirSync(join(path, '..'), { recursive: true })
  const db = new Database(path)
  try {
    db.exec(`CREATE TABLE project_event (project TEXT, number INTEGER, event TEXT);
      PRAGMA application_id = ${PROJECT_APPLICATION};
      PRAGMA user_version = ${PROJECT_FORMAT - 1};`)
  } finally { db.close() }
}
const run = (script, args, env) => Bun.spawnSync([process.execPath, '-e', script, ...args], {
  cwd: root, env: { ...process.env, ...env },
})

test('a named project keeps its journal in its own work area; there is no override path', () => {
  const dir = folder()
  try {
    expect(dbPath(dir, name)).toBe(join(dir, '.work', 'test', 'journal.db'))
    expect(legacyDbPath({ HOME: '/home/someone' })).toBe('/home/someone/.aristoteles/aristoteles.db')
    expect(legacyDbPath({})).toMatch(/\/\.aristoteles\/aristoteles\.db$/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an empty named journal opens at the current format with no project row', async () => {
  const dir = folder()
  try {
    const opened = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* openEmptyProjectJournal(dir, name, { HOME: join(dir, 'home') })
      return {
        database: journal.database.href,
        directory: journal.directory.href,
        events: yield* journal.eventsAfter(0),
      }
    })))
    const path = join(dir, '.work', 'test', 'journal.db')
    expect(existsSync(path)).toBe(true)
    expect(opened.database).toBe(pathToFileURL(path).href)
    expect(opened.directory).toBe(pathToFileURL(dir).href)
    expect(opened.events).toEqual([])
    expect(version(path)).toBe(PROJECT_FORMAT)
    expect(application(path)).toBe(PROJECT_APPLICATION)
    expect(query(path, (db) => db.query('SELECT count(*) AS rows FROM project_event').get())).toEqual({ rows: 0 })
    // The project area and its store are the owner's alone.
    expect(statSync(join(dir, '.work', 'test')).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the old flat .work/journal.db layout is refused with the named start command', async () => {
  const dir = folder()
  try {
    const path = join(dir, '.work', 'journal.db')
    oldJournal(path)
    const before = readFileSync(path)
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(openEmptyProjectJournal(dir, name))))
    expect(outcome).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (outcome._tag === 'Failure') {
      expect(outcome.failure.why).toContain('old flat work layout')
      expect(outcome.failure.why).toContain('work session start --project=<name>')
    }
    expect(readFileSync(path)).toEqual(before)
    // The refusal is the same for an ordinary status command.
    Bun.spawnSync(['git', '-C', dir, 'init', '-q'])
    Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner'])
    const status = Bun.spawnSync([process.execPath, join(root, 'bin', 'work.js'), 'status'], {
      cwd: dir, env: { ...process.env, WORK_DIR: dir, HOME: join(dir, 'home') }, stdin: 'ignore',
    })
    expect(status.exitCode).toBe(1)
    expect(status.stdout.toString() + status.stderr.toString()).toContain('work session start --project=<name>')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a named journal of an old format is refused by name, never migrated', async () => {
  const dir = folder()
  try {
    const path = join(dir, '.work', 'test', 'journal.db')
    oldJournal(path)
    const before = readFileSync(path)
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(openEmptyProjectJournal(dir, name))))
    expect(outcome).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (outcome._tag === 'Failure') {
      expect(outcome.failure.why).toContain(`${path} is an old format journal`)
      expect(outcome.failure.why).toContain('left unchanged')
    }
    expect(readFileSync(path)).toEqual(before)
    expect(existsSync(join(dir, '.work', 'test', 'lock-owners'))).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the legacy home store is reported as ignored when the named journal is in use', () => {
  const dir = folder()
  try {
    const home = join(dir, 'home')
    const legacy = join(home, '.aristoteles', 'aristoteles.db')
    oldJournal(legacy)
    const before = readFileSync(legacy)
    const script = `
      import { Effect } from 'effect'
      import { ProjectName } from ${JSON.stringify(join(root, 'src/domain/project/values.ts'))}
      import { openEmptyProjectJournal } from ${JSON.stringify(join(root, 'src/store/project.ts'))}
      const journal = await Effect.runPromise(Effect.scoped(
        openEmptyProjectJournal(process.argv[1], ProjectName.make('test'), { HOME: process.argv[2] })))
      console.log(journal.database.href)
    `
    const outcome = run(script, [dir, home], { HOME: home })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stderr.toString()).toContain(`${legacy} (old format, ignored)`)
    const fresh = join(dir, '.work', 'test', 'journal.db')
    expect(outcome.stdout.toString()).toContain(pathToFileURL(fresh).href)
    expect(version(fresh)).toBe(PROJECT_FORMAT)
    expect(readFileSync(legacy)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a newer-format named journal is refused, not called old', async () => {
  const dir = folder()
  try {
    const path = join(dir, '.work', 'test', 'journal.db')
    mkdirSync(join(dir, '.work', 'test'), { recursive: true })
    const db = new Database(path)
    try {
      db.exec(`CREATE TABLE project_event (project TEXT, number INTEGER, event TEXT);
        PRAGMA application_id = ${PROJECT_APPLICATION};
        PRAGMA user_version = ${PROJECT_FORMAT + 1};`)
    } finally { db.close() }
    const before = readFileSync(path)
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(openProjectJournal(pathToFileURL(dir), name, 'Read'))))
    expect(outcome).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (outcome._tag === 'Failure') expect(outcome.failure.why).toContain('newer aristoteles')
    expect(readFileSync(path)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a symlinked .work area or named journal is refused before anything is written through it', async () => {
  const dir = folder()
  const outside = folder()
  try {
    symlinkSync(outside, join(dir, '.work'))
    expect(await Effect.runPromise(Effect.scoped(
      Effect.result(openEmptyProjectJournal(dir, name, { HOME: join(dir, 'home') })),
    ))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(existsSync(join(outside, 'journal.db'))).toBe(false)
    rmSync(join(dir, '.work'))

    mkdirSync(join(dir, '.work', 'test'), { recursive: true, mode: 0o700 })
    mkdirSync(join(outside, 'test'), { recursive: true })
    writeFileSync(join(outside, 'test', 'journal.db'), 'keep')
    symlinkSync(join(outside, 'test', 'journal.db'), join(dir, '.work', 'test', 'journal.db'))
    expect(await Effect.runPromise(Effect.scoped(
      Effect.result(openEmptyProjectJournal(dir, name, { HOME: join(dir, 'home') })),
    ))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(readFileSync(join(outside, 'test', 'journal.db'), 'utf8')).toBe('keep')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test.skipIf(rootUser)('an unreadable named journal is reported as ignored and the default opens', () => {
  const dir = folder()
  const path = join(dir, '.work', 'test', 'journal.db')
  try {
    oldJournal(path)
    writeFileSync(path, '', { mode: 0o000 })
    const script = `
      import { Effect } from 'effect'
      import { ProjectName } from ${JSON.stringify(join(root, 'src/domain/project/values.ts'))}
      import { openEmptyProjectJournal } from ${JSON.stringify(join(root, 'src/store/project.ts'))}
      const journal = await Effect.runPromise(Effect.scoped(
        openEmptyProjectJournal(process.argv[1], ProjectName.make('test'), { HOME: process.argv[2] })))
      console.log(journal.database.href)
    `
    const outcome = run(script, [dir, join(dir, 'home')], { HOME: join(dir, 'home') })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stdout.toString()).toContain(pathToFileURL(path).href)
  } finally {
    try { rmSync(path, { force: true }) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the flat layout is not reachable through a relative database name either', async () => {
  const dir = folder()
  try {
    mkdirSync(join(dir, '.work', 'test'), { recursive: true })
    writeFileSync(join(dir, '.work', 'test', 'journal.db'), '')
    const overlay = await Effect.runPromise(Effect.scoped(
      Effect.result(openProjectJournal(pathToFileURL(dir), name, 'Create', { ARISTOTELES_DB: 'store.db' })),
    ))
    // A removed override is not a second path: the named journal is the one that opens, and no
    // store beside it is created.
    expect(overlay._tag).toBe('Success')
    expect(existsSync(join(dir, '.work', 'test', 'journal.db'))).toBe(true)
    expect(existsSync(join(dir, 'store.db'))).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
