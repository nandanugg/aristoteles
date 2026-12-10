import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect } from 'effect'
import { dbPath, legacyDbPath } from '../src/store/path.ts'
import { openEmptyProjectJournal, openProjectJournal } from '../src/store/project.ts'
import { PROJECT_APPLICATION, PROJECT_EVENTS, PROJECT_FORMAT } from '../src/store/schema.ts'
import { Env } from '../src/services/io.ts'
import { stopPageServer } from './page-server.ts'

const root = resolve(import.meta.dir, '..')
const folder = () => mkdtempSync(join(tmpdir(), 'journal-path-'))
const rootUser = typeof process.getuid === 'function' && process.getuid() === 0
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

test('an old journal at the default path is refused by name, never migrated', async () => {
  const dir = folder()
  try {
    const path = join(dir, '.work', 'journal.db')
    oldJournal(path)
    const before = readFileSync(path)
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(openEmptyProjectJournal(dir, { HOME: join(dir, 'home') }))))
    expect(outcome).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (outcome._tag === 'Failure') {
      expect(outcome.failure.why).toContain(`${path} is an old format journal`)
      expect(outcome.failure.why).toContain('left unchanged')
    }
    expect(readFileSync(path)).toEqual(before)
    expect(existsSync(join(dir, '.work', 'lock-owners'))).toBe(false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// The review's regression: a previous-format journal at the new default path must reach the
// person through every entry point, not as a generic format refusal or "no project".
test('status, start and plain work name the old default journal and leave it alone', () => {
  const dir = folder()
  try {
    Bun.spawnSync(['git', '-C', dir, 'init', '-q'])
    Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner'])
    const path = join(dir, '.work', 'journal.db')
    oldJournal(path)
    const before = readFileSync(path)
    const bin = join(root, 'bin', 'work.js')
    const cli = (args) => {
      const env = { ...process.env, WORK_DIR: dir, HOME: join(dir, 'home'), WORK_NO_OPEN: '1', WORK_PORT: '0' }
      delete env.ARISTOTELES_DB
      delete env.ARISTOTELES_TOKEN
      delete env.ARISTOTELES_SESSION
      const result = Bun.spawnSync([process.execPath, bin, ...args], { cwd: dir, env, stdin: 'ignore' })
      return { code: result.exitCode, out: result.stdout.toString() + result.stderr.toString() }
    }
    for (const args of [['status'], ['start', '--detach'], []]) {
      const ran = cli(args)
      expect({ args, code: ran.code }).toEqual({ args, code: 1 })
      expect(ran.out).toContain(`${path} (old format, ignored)`)
      expect(ran.out).toContain('old format journal')
      expect(readFileSync(path)).toEqual(before)
    }
    // No fresh store, lock store, page record or page was created beside the old journal.
    expect(existsSync(join(dir, '.work', 'locks.db'))).toBe(false)
    expect(existsSync(join(dir, '.work', 'lock-owners'))).toBe(false)
    expect(existsSync(join(dir, '.work', 'project-ui'))).toBe(false)
  } finally {
    stopPageServer(join(dir, '.work', 'journal.db'), dir)
    rmSync(dir, { recursive: true, force: true })
  }
}, 30_000)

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

test('a current-format legacy store without this project is left alone without a notice', () => {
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
      db.query('INSERT INTO project_event (project, number, event) VALUES (?, ?, ?)')
        .run(pathToFileURL(join(dir, 'another-project')).href, 1, '{}')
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
    expect(outcome.stderr.toString()).not.toContain('not used')
    expect(outcome.stdout.toString()).toContain(pathToFileURL(join(dir, '.work', 'journal.db')).href)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a current-format legacy store with this project says it is not used', () => {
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
      db.query('INSERT INTO project_event (project, number, event) VALUES (?, ?, ?)')
        .run(pathToFileURL(resolve(dir)).href, 1, '{}')
    } finally { db.close() }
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
    const fresh = join(dir, '.work', 'journal.db')
    expect(outcome.stderr.toString()).toContain(
      `${legacy} (current format, not used; the journal is now ${fresh})`,
    )
    expect(outcome.stdout.toString()).toContain(pathToFileURL(fresh).href)
    expect(version(fresh)).toBe(PROJECT_FORMAT)
    expect(query(fresh, (opened) => opened.query('SELECT count(*) AS rows FROM project_event').get()))
      .toEqual({ rows: 0 })
    expect(readFileSync(legacy)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test.skipIf(rootUser)('an unreadable configured journal is reported as ignored and the default opens', () => {
  const dir = folder()
  const old = join(dir, 'old.db')
  try {
    oldJournal(old)
    const before = readFileSync(old)
    chmodSync(old, 0o000)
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
    chmodSync(old, 0o600)
    expect(readFileSync(old)).toEqual(before)
  } finally {
    try { chmodSync(old, 0o600) } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a newer-format configured journal is refused, not called old', () => {
  const dir = folder()
  try {
    const path = join(dir, 'newer.db')
    const db = new Database(path)
    try {
      db.exec(`CREATE TABLE project_event (project TEXT, number INTEGER, event TEXT);
        PRAGMA application_id = ${PROJECT_APPLICATION};
        PRAGMA user_version = ${PROJECT_FORMAT + 1};`)
    } finally { db.close() }
    const before = readFileSync(path)
    const script = `
      import { Effect } from 'effect'
      import { openEmptyProjectJournal } from ${JSON.stringify(join(root, 'src/store/project.ts'))}
      try {
        await Effect.runPromise(Effect.scoped(
          openEmptyProjectJournal(process.argv[1], { ARISTOTELES_DB: 'newer.db' })))
      } catch (error) {
        console.error(error.why ?? error.message)
        process.exit(1)
      }
    `
    const outcome = run(script, [dir], { HOME: join(dir, 'home') })
    expect(outcome.exitCode).toBe(1)
    expect(outcome.stderr.toString()).toContain('newer aristoteles')
    expect(outcome.stderr.toString()).not.toContain('old format, ignored')
    expect(existsSync(join(dir, '.work', 'journal.db'))).toBe(false)
    expect(readFileSync(path)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('an ignored old configured journal with no default names the right file', async () => {
  const dir = folder()
  try {
    const old = join(dir, 'old.db')
    oldJournal(old)
    const before = readFileSync(old)
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(
      openProjectJournal(pathToFileURL(dir), 'Write').pipe(
        Effect.provideService(Env, { vars: { ARISTOTELES_DB: 'old.db', HOME: join(dir, 'home') } })),
    )))
    expect(outcome).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (outcome._tag === 'Failure') {
      expect(outcome.failure.why).toContain('was ignored')
      expect(outcome.failure.why).toContain('does not exist yet')
    }
    expect(existsSync(join(dir, '.work', 'journal.db'))).toBe(false)
    expect(readFileSync(old)).toEqual(before)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a symlinked .work area or journal is refused before anything is written through it', async () => {
  const dir = folder()
  const outside = folder()
  try {
    symlinkSync(outside, join(dir, '.work'))
    expect(await Effect.runPromise(Effect.scoped(
      Effect.result(openEmptyProjectJournal(dir, { HOME: join(dir, 'home') })),
    ))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(existsSync(join(outside, 'journal.db'))).toBe(false)
    rmSync(join(dir, '.work'))

    const link = join(outside, 'linked.db')
    writeFileSync(link, 'keep')
    symlinkSync(link, join(dir, 'link.db'))
    expect(await Effect.runPromise(Effect.scoped(
      Effect.result(openEmptyProjectJournal(dir, { ARISTOTELES_DB: 'link.db', HOME: join(dir, 'home') })),
    ))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(readFileSync(link, 'utf8')).toBe('keep')
    rmSync(join(dir, 'link.db'))

    symlinkSync(join(outside, 'missing.db'), join(dir, 'dangling.db'))
    expect(await Effect.runPromise(Effect.scoped(
      Effect.result(openEmptyProjectJournal(dir, { ARISTOTELES_DB: 'dangling.db', HOME: join(dir, 'home') })),
    ))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(existsSync(join(outside, 'missing.db'))).toBe(false)
    rmSync(join(dir, 'dangling.db'))

    mkdirSync(join(dir, '.work'), { mode: 0o700 })
    symlinkSync(join(outside, 'default.db'), join(dir, '.work', 'journal.db'))
    expect(await Effect.runPromise(Effect.scoped(
      Effect.result(openEmptyProjectJournal(dir, { HOME: join(dir, 'home') })),
    ))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(existsSync(join(outside, 'default.db'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
