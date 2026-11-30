import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect } from 'effect'
import { dbPath, legacyDbPath } from '../src/store/path.ts'
import { openEmptyProjectJournal } from '../src/store/project.ts'
import { PROJECT_APPLICATION, PROJECT_EVENTS, PROJECT_FORMAT } from '../src/store/schema.ts'

const root = resolve(import.meta.dir, '..')
const folder = () => mkdtempSync(join(tmpdir(), 'journal-path-'))
const query = (path, read) => {
  const db = new Database(path, { readonly: true })
  try { return read(db) } finally { db.close() }
}
const version = (path) => query(path, (db) => db.query('PRAGMA user_version').get()).user_version
const application = (path) => query(path, (db) => db.query('PRAGMA application_id').get()).application_id

// Writes an older journal of this application: the row shape may differ, the identity may not.
const oldJournal = (path) => {
  mkdirSync(dirname(path), { recursive: true })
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

test('the journal defaults to the project private area; ARISTOTELES_DB overrides it', () => {
  const dir = folder()
  try {
    expect(dbPath(dir, {})).toBe(join(dir, '.work', 'journal.db'))
    expect(dbPath(dir, { ARISTOTELES_DB: 'store.db' })).toBe(join(dir, 'store.db'))
    expect(dbPath(dir, { ARISTOTELES_DB: join(dir, 'nested', 'store.db') })).toBe(join(dir, 'nested', 'store.db'))
    expect(dbPath(dir, { ARISTOTELES_DB: '/var/tmp/store.db' })).toBe('/var/tmp/store.db')
    expect(legacyDbPath({ HOME: '/home/someone' })).toBe('/home/someone/.aristoteles/aristoteles.db')
    expect(legacyDbPath({})).toMatch(/\/\.aristoteles\/aristoteles\.db$/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an empty project journal opens at the current format with no project row', async () => {
  const dir = folder()
  try {
    const opened = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* openEmptyProjectJournal(dir, { HOME: join(dir, 'home') })
      return {
        database: journal.database.href,
        directory: journal.directory.href,
        events: yield* journal.eventsAfter(0),
      }
    })))
    const path = join(dir, '.work', 'journal.db')
    expect(existsSync(path)).toBe(true)
    expect(opened.database).toBe(pathToFileURL(path).href)
    expect(opened.directory).toBe(pathToFileURL(dir).href)
    expect(opened.events).toEqual([])
    expect(version(path)).toBe(PROJECT_FORMAT)
    expect(application(path)).toBe(PROJECT_APPLICATION)
    expect(query(path, (db) => db.query('SELECT count(*) AS rows FROM project_event').get())).toEqual({ rows: 0 })
    // The private area and its store are the owner's alone.
    expect(statSync(join(dir, '.work')).mode & 0o777).toBe(0o700)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('ARISTOTELES_DB names the journal, resolved against the project directory', async () => {
  const dir = folder()
  try {
    const journal = await Effect.runPromise(Effect.scoped(
      openEmptyProjectJournal(dir, { ARISTOTELES_DB: 'nested/store.db' }),
    ))
    const path = join(dir, 'nested', 'store.db')
    expect(journal.database.href).toBe(pathToFileURL(path).href)
    expect(version(path)).toBe(PROJECT_FORMAT)
    expect(existsSync(join(dir, '.work', 'journal.db'))).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an old-format configured journal is reported, left untouched, and the default opens', () => {
  const dir = folder()
  try {
    const old = join(dir, 'old.db')
    oldJournal(old)
    const before = readFileSync(old)
    const script = `
      import { Effect } from 'effect'
      import { openEmptyProjectJournal } from ${JSON.stringify(join(root, 'src/store/project.ts'))}
      const journal = await Effect.runPromise(Effect.scoped(
        openEmptyProjectJournal(process.argv[1], { ARISTOTELES_DB: 'old.db' })))
      console.log(journal.database.href)
    `
    const outcome = run(script, [dir], { HOME: join(dir, 'home') })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stderr.toString()).toContain(`${old} (old format, ignored)`)
    const fresh = join(dir, '.work', 'journal.db')
    expect(outcome.stdout.toString()).toContain(pathToFileURL(fresh).href)
    expect(version(fresh)).toBe(PROJECT_FORMAT)
    expect(readFileSync(old)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an old journal at the default path is refused, never migrated', async () => {
  const dir = folder()
  try {
    const path = join(dir, '.work', 'journal.db')
    oldJournal(path)
    const before = readFileSync(path)
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(openEmptyProjectJournal(dir, { HOME: join(dir, 'home') }))))
    expect(outcome).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(readFileSync(path)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('the legacy home store is reported as ignored when the default journal is in use', () => {
  const dir = folder()
  try {
    const home = join(dir, 'home')
    const legacy = join(home, '.aristoteles', 'aristoteles.db')
    oldJournal(legacy)
    const before = readFileSync(legacy)
    const script = `
      import { Effect } from 'effect'
      import { openEmptyProjectJournal } from ${JSON.stringify(join(root, 'src/store/project.ts'))}
      const journal = await Effect.runPromise(Effect.scoped(
        openEmptyProjectJournal(process.argv[1], { HOME: process.argv[2] })))
      console.log(journal.database.href)
    `
    const outcome = run(script, [dir, home], { HOME: home })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stderr.toString()).toContain(`${legacy} (old format, ignored)`)
    const fresh = join(dir, '.work', 'journal.db')
    expect(outcome.stdout.toString()).toContain(pathToFileURL(fresh).href)
    expect(version(fresh)).toBe(PROJECT_FORMAT)
    expect(readFileSync(legacy)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a current-format legacy store is left alone without a notice', () => {
  const dir = folder()
  try {
    const home = join(dir, 'home')
    const legacy = join(home, '.aristoteles', 'aristoteles.db')
    mkdirSync(join(home, '.aristoteles'), { recursive: true })
    const db = new Database(legacy)
    try {
      db.exec(`${PROJECT_EVENTS}
        PRAGMA application_id = ${PROJECT_APPLICATION};
        PRAGMA user_version = ${PROJECT_FORMAT};`)
    } finally { db.close() }
    const script = `
      import { Effect } from 'effect'
      import { openEmptyProjectJournal } from ${JSON.stringify(join(root, 'src/store/project.ts'))}
      const journal = await Effect.runPromise(Effect.scoped(
        openEmptyProjectJournal(process.argv[1], { HOME: process.argv[2] })))
      console.log(journal.database.href)
    `
    const outcome = run(script, [dir, home], { HOME: home })
    expect(outcome.exitCode).toBe(0)
    expect(outcome.stderr.toString()).not.toContain('ignored')
    expect(outcome.stdout.toString()).toContain(pathToFileURL(join(dir, '.work', 'journal.db')).href)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
