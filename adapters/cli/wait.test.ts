import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DateTime, Effect } from 'effect'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import {
  Address, ProjectName, ReadPosition, StaffKey, StaffSessionKey, staffedIn,
  type Of, type Project, type Refusal,
} from '../../core/schema/project.ts'
import { currentHost, digest, type Journal } from '../../core/services/project.ts'
import { create, open, session, staff, startFixtureSession, startSession, withJournal } from '../../src/store/project.probe.ts'
import { initialStaffing, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { cliQuestion, ownerAuthority } from '../../src/store/question.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import {
  noteStaffActivity, readLiveness, readLivenessRecords, recordLivenessObservation,
} from '../live/liveness.ts'
import { runProjectCli } from './project.ts'

const name = ProjectName.make('test')
const runKey = String(session.key).slice('session:'.length)
const token = 'run.' + runKey + '.' + '5'.repeat(64)
const otherKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const workBin = resolve(import.meta.dir, '../../bin/work.js')
const questionYaml = Bun.YAML.stringify({
  key: 'question:wait', owner: { _tag: 'Project' }, text: 'Which wording should wait use?',
  expects: { _tag: 'ShortAnswer' },
})

const mux = (dir: string, ...args: string[]) => {
  const env = { ...process.env }
  for (const key of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET']) delete env[key]
  return Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args], { env })
}

const until = (read: () => boolean, description: string) => Effect.promise(async () => {
  const deadline = Date.now() + 8_000
  do {
    if (read()) return
    await Bun.sleep(20)
  } while (Date.now() < deadline)
  throw new Error('Did not observe ' + description)
})

const withStaff = async <A>(
  path: string,
  body: (context: { readonly dir: string; readonly journal: Journal; readonly project: Project }) => Effect.Effect<A, Refusal>,
): Promise<A> => {
  const dir = dirname(dirname(path))
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const opened = yield* create(journal)
      const started = yield* startFixtureSession(journal, opened.state, session)
      const area = join(path, 'project-runs')
      mkdirSync(area, { recursive: true })
      writeFileSync(join(area, runKey + '.json'), JSON.stringify({
        _tag: 'Staff', session: { _tag: 'Session', key: session.key },
        verifier: digest(token), proof: digest('test'),
      }))
      expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + runKey, 'sleep', '60').exitCode).toBe(0)
      return yield* body({ dir, journal, project: started.state })
    })))
  } finally {
    mux(dir, 'kill-server')
  }
}

const withHostStaff = async <A>(
  path: string,
  body: (context: {
    readonly dir: string; readonly path: string; readonly journal: Journal; readonly project: Project
    readonly otherStaffKey: Of<typeof StaffKey>
  }) => Effect.Effect<A, Refusal>,
): Promise<A> => {
  const dir = dirname(dirname(path))
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const project = yield* sharedStaffing(journal)
      const host = yield* startSession(journal, project, {
        key: session.key, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
      })
      const otherStaff = initialStaffing().staff.get(StaffKey.make('staff:other'))!
      const started = yield* startSession(journal, host.state, {
        key: otherKey, staff: otherStaff.key,
        address: { _tag: 'Pane', id: Address.Pane.make('%3') }, staffedIn: staffedIn(project),
      })
      const area = join(path, 'project-runs')
      mkdirSync(area, { recursive: true })
      writeFileSync(join(area, runKey + '.json'), JSON.stringify({
        _tag: 'Staff', session: { _tag: 'Session', key: session.key },
        verifier: digest(token), proof: digest('test'),
      }))
      writeFileSync(currentHost(dir, name), JSON.stringify({ key: session.key, address: session.address }))
      expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + runKey, 'sleep', '60').exitCode).toBe(0)
      return yield* body({ dir, path, journal, project: started.state, otherStaffKey: otherStaff.key })
    })))
  } finally {
    mux(dir, 'kill-server')
  }
}

const backdateSession = (path: string, key: Of<typeof StaffSessionKey>, at: number) => {
  const db = new Database(join(path, 'journal.db'))
  try {
    for (const row of db.query<{ number: number; event: string }, []>(
      'SELECT number, event FROM project_event ORDER BY number').all()) {
      const event = JSON.parse(row.event) as { line: string; key?: string; at: string }
      if (event.line !== 'Session' || event.key !== String(key)) continue
      event.at = new Date(at).toISOString()
      db.query('UPDATE project_event SET event = ? WHERE number = ?').run(JSON.stringify(event), row.number)
    }
  } finally { db.close() }
}

const runWait = (
  dir: string, args: readonly string[], env: Readonly<Record<string, string | undefined>>,
) => {
  const out: string[] = []
  const err: string[] = []
  const pending = runProjectCli(args, {
    cwd: dir, env, isTTY: false,
    out: (line) => out.push(line), err: (line) => err.push(line),
  })
  const result = Promise.race([pending, Bun.sleep(8_000).then(() => 'timeout' as const)])
  return { pending, result, out, err }
}

test('an idle staff wait records its pid beside the journal without changing the journal or read position', () =>
  withJournal((path) => withStaff(path, ({ dir, journal, project }) => Effect.gen(function* () {
    const beforeEvents = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    const before = yield* readOpenProject(journal)
    const wait = runWait(dir, ['wait', '--on=' + project.read, '--noguide'], { ARISTOTELES_TOKEN: token })
    yield* until(() => readLiveness(dir, name, session.key)?.wait._tag === 'Waiting', 'the idle wait pid')
    expect(readLiveness(dir, name, session.key)?.wait).toMatchObject({
      _tag: 'Waiting', pid: process.pid,
    })
    yield* until(() => wait.out.join('\n').includes('Nothing is due.'), 'the idle wait lines')
    expect(wait.out.join('\n')).toContain('Nothing is due.')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(beforeEvents)
    expect((yield* readOpenProject(journal)).read).toBe(before.read)
    const current = yield* readOpenProject(journal)
    yield* observeSession(journal, current, session.key, 'Ended')
    yield* Effect.promise(() => wait.result)
    expect(readLiveness(dir, name, session.key)?.wait).toEqual({ _tag: 'None' })
  }))), 20_000)

test('a due question returns the long-running wait and clears its recorded pid', () =>
  withJournal((path) => withStaff(path, ({ dir, journal, project }) => Effect.gen(function* () {
    const beforeEvents = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    const wait = runWait(dir, ['wait', '--on=' + project.read, '--noguide'], { ARISTOTELES_TOKEN: token })
    yield* until(() => readLiveness(dir, name, session.key)?.wait._tag === 'Waiting', 'the idle wait pid')
    const asked = yield* cliQuestion(journal, ownerAuthority, 'question', String(staff.key),
      project.read, questionYaml)
    const status = yield* Effect.promise(() => wait.result)
    expect(status).toBe(0)
    expect(wait.out.join('\n')).toContain('Which wording should wait use?')
    expect(readLiveness(dir, name, session.key)?.wait).toEqual({ _tag: 'None' })
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(beforeEvents + 1)
    expect((yield* readOpenProject(journal)).read).toBe(asked.state.read)
    expect(Number(asked.state.read)).toBe(project.read + 1)
  }))), 20_000)

test('a SIGTERM clears the long-running wait pid before the process ends', () =>
  withJournal((path) => withStaff(path, ({ dir, journal, project }) => Effect.gen(function* () {
    const beforeEvents = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    const env: Record<string, string | undefined> = { ...process.env, WORK_DIR: dir, ARISTOTELES_TOKEN: token }
    for (const key of ['TMUX', 'TMUX_PANE', 'T3CODE_THREAD_ID', 'ARISTOTELES_SESSION']) delete env[key]
    const child = Bun.spawn([process.execPath, workBin, 'wait', '--on=' + project.read, '--noguide'], {
      cwd: dir, env, stdout: 'ignore', stderr: 'ignore',
    })
    try {
      yield* until(() => {
        const record = readLiveness(dir, name, session.key)
        return record?.wait._tag === 'Waiting' && Number(record.wait.pid) === child.pid
      }, 'the child wait pid')
      child.kill('SIGTERM')
      yield* Effect.promise(() => child.exited)
      yield* until(() => readLiveness(dir, name, session.key)?.wait._tag === 'None', 'the cleared wait pid')
      expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(beforeEvents)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
      yield* Effect.promise(() => child.exited)
    }
  }))), 30_000)

test('a retired session ends the long-running wait with RetiredSession and clears its wait pid', () =>
  withJournal((path) => withStaff(path, ({ dir, journal, project }) => Effect.gen(function* () {
    const wait = runWait(dir, ['wait', '--on=' + project.read, '--noguide'], { ARISTOTELES_TOKEN: token })
    yield* until(() => readLiveness(dir, name, session.key)?.wait._tag === 'Waiting', 'the idle wait pid')
    const current = yield* readOpenProject(journal)
    yield* observeSession(journal, current, session.key, 'Ended')
    const status = yield* Effect.promise(() => wait.result)
    expect(status).toBe(1)
    expect(wait.err.join('\n')).toContain('RetiredSession')
    expect(readLiveness(dir, name, session.key)?.wait).toEqual({ _tag: 'None' })
  }))), 20_000)

test('the host wait warns that a quiet staff member should be checked', () =>
  withJournal((path) => withHostStaff(path, ({ dir, path: area, journal, otherStaffKey }) =>
    Effect.gen(function* () {
      const now = Date.now()
      backdateSession(area, otherKey, now - 4 * 60_000)
      noteStaffActivity(dir, name, otherStaffKey, otherKey, DateTime.makeUnsafe(now - 4 * 60_000))
      const current = yield* readOpenProject(journal)
      const wait = runWait(dir, ['wait', '--on=' + current.read, '--noguide'],
        { ARISTOTELES_TOKEN: token, TMUX_PANE: '%2' })
      yield* until(() => wait.out.join('\n').includes(
        'Warning · Worker is quiet. Check that staff.'), 'the quiet warning')
      yield* until(() => readLiveness(dir, name, session.key)?.wait._tag === 'Waiting', 'the host wait pid')
      yield* cliQuestion(journal, ownerAuthority, 'question', String(staff.key), current.read, questionYaml)
      const status = yield* Effect.promise(() => wait.result)
      expect(status).toBe(0)
      expect(wait.out.join('\n')).toContain('Warning · Worker is quiet. Check that staff.')
      expect(readLiveness(dir, name, session.key)?.wait).toEqual({ _tag: 'None' })
    }))), 20_000)

test('the host wait warns that a gone staff member stops answering', () =>
  withJournal((path) => withHostStaff(path, ({ dir, path: area, journal, otherStaffKey }) =>
    Effect.gen(function* () {
      const now = Date.now()
      backdateSession(area, otherKey, now - 11 * 60_000)
      noteStaffActivity(dir, name, otherStaffKey, otherKey, DateTime.makeUnsafe(now - 11 * 60_000))
      recordLivenessObservation(dir, name, otherStaffKey, otherKey, { _tag: 'Ended' },
        DateTime.makeUnsafe(now - 1_000))
      const current = yield* readOpenProject(journal)
      const wait = runWait(dir, ['wait', '--on=' + current.read, '--noguide'],
        { ARISTOTELES_TOKEN: token, TMUX_PANE: '%2' })
      yield* until(() => wait.out.join('\n').includes(
        'Warning · Worker stops answering. Check the pane or thread.'), 'the gone warning')
      yield* until(() => readLiveness(dir, name, session.key)?.wait._tag === 'Waiting', 'the host wait pid')
      yield* cliQuestion(journal, ownerAuthority, 'question', String(staff.key), current.read, questionYaml)
      const status = yield* Effect.promise(() => wait.result)
      expect(status).toBe(0)
      expect(wait.out.join('\n')).toContain('Warning · Worker stops answering. Check the pane or thread.')
      expect(readLiveness(dir, name, session.key)?.wait).toEqual({ _tag: 'None' })
    }))), 20_000)

test('owner wait returns at once and records no staff wait pid', () =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      yield* create(journal)
    })))
    const wait = runWait(dir, ['wait', '--noguide'], {})
    const status = await wait.result
    expect(status).toBe(0)
    expect(wait.out.join('\n').length).toBeGreaterThan(0)
    expect(readLivenessRecords(dir, name).size).toBe(0)
  }), 20_000)
