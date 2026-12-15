import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DateTime, Effect } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { ProjectName, ReadPosition, type Refusal } from '../../core/schema/project.ts'
import { digest, type Journal } from '../../core/services/project.ts'
import { create, open, session, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { noteStaffActivity, readLiveness, readLivenessRecords } from '../live/liveness.ts'
import { runProjectCli } from './project.ts'

const name = ProjectName.make('test')
const runKey = String(session.key).slice('session:'.length)
const token = 'run.' + runKey + '.' + '5'.repeat(64)

const mux = (dir: string, ...args: string[]) => {
  const env = { ...process.env }
  for (const key of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET']) delete env[key]
  return Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args], { env })
}

const run = (dir: string, args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}) => {
  const out: string[] = []
  const err: string[] = []
  return Effect.promise(() => runProjectCli(args, {
    cwd: dir, env, isTTY: false,
    out: (line) => out.push(line), err: (line) => err.push(line),
  })).pipe(Effect.map((status) => ({ status, out: out.join('\n'), err: err.join('\n') })))
}

const withStaff = async <A>(
  path: string, body: (context: { readonly dir: string; readonly journal: Journal }) => Effect.Effect<A, Refusal>,
): Promise<A> => {
  const dir = dirname(dirname(path))
  try {
    return await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const opened = yield* create(journal)
      yield* startFixtureSession(journal, opened.state, session)
      const area = join(path, 'project-runs')
      mkdirSync(area, { recursive: true })
      writeFileSync(join(area, runKey + '.json'), JSON.stringify({
        _tag: 'Staff', session: { _tag: 'Session', key: session.key },
        verifier: digest(token), proof: digest('test'),
      }))
      expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + runKey, 'sleep', '60').exitCode).toBe(0)
      return yield* body({ dir, journal })
    })))
  } finally {
    mux(dir, 'kill-server')
  }
}

test('work ping touches the authenticated staff session liveness record and leaves the journal unchanged', () =>
  withJournal((path) => withStaff(path, ({ dir, journal }) => Effect.gen(function* () {
    noteStaffActivity(dir, name, session.staff, session.key, DateTime.makeUnsafe(1_000))
    const beforeEvents = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    const before = yield* readOpenProject(journal)
    const result = yield* run(dir, ['ping', '--noguide'], { ARISTOTELES_TOKEN: token })
    expect({ status: result.status, err: result.err }).toEqual({ status: 0, err: '' })
    expect(result.out).toContain('Pong ' + String(session.key) + ' ')
    expect(result.out).not.toContain(token)
    const record = readLiveness(dir, name, session.key)
    expect(record?.staff).toBe(session.staff)
    expect(record?.at.epochMilliseconds).toBeGreaterThan(1_000)
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(beforeEvents)
    expect((yield* readOpenProject(journal)).read).toBe(before.read)
  }))))

test('work ping prints its live-work guide', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    const result = yield* run(dir, ['ping'], { ARISTOTELES_TOKEN: token })
    expect(result.status).toBe(0)
    expect(result.out).toContain('[guide live-work]')
  }))))

test('a staff CLI act touches the liveness record without appending a journal event', () =>
  withJournal((path) => withStaff(path, ({ dir, journal }) => Effect.gen(function* () {
    noteStaffActivity(dir, name, session.staff, session.key, DateTime.makeUnsafe(1_000))
    const beforeEvents = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    const result = yield* run(dir, ['status', '--noguide'], { ARISTOTELES_TOKEN: token })
    expect({ status: result.status, err: result.err }).toEqual({ status: 0, err: '' })
    expect(readLiveness(dir, name, session.key)?.at.epochMilliseconds).toBeGreaterThan(1_000)
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(beforeEvents)
  }))))

test('a refused staff command leaves the liveness record untouched', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    noteStaffActivity(dir, name, session.staff, session.key, DateTime.makeUnsafe(1_000))
    const result = yield* run(dir, ['status', '--noguide'], {
      ARISTOTELES_TOKEN: 'run.' + 'a'.repeat(32) + '.' + 'b'.repeat(64),
    })
    expect(result.status).toBe(1)
    expect(result.err).toContain('RetiredSession')
    expect(readLiveness(dir, name, session.key)?.at.epochMilliseconds).toBe(1_000)
  }))))

test('owner work commands leave staff liveness untouched', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    const result = yield* run(dir, ['status', '--noguide'])
    expect({ status: result.status, err: result.err }).toEqual({ status: 0, err: '' })
    expect(readLivenessRecords(dir, name).size).toBe(0)
    noteStaffActivity(dir, name, session.staff, session.key, DateTime.makeUnsafe(1_000))
    expect((yield* run(dir, ['status', '--noguide'])).status).toBe(0)
    expect(readLiveness(dir, name, session.key)?.at.epochMilliseconds).toBe(1_000)
  }))))

test('work ping refuses the owner shell and leaves no liveness record', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    const result = yield* run(dir, ['ping', '--noguide'])
    expect(result.status).toBe(1)
    expect(result.err).toContain('WrongActor')
    expect(readLivenessRecords(dir, name).size).toBe(0)
  }))))

test('work ping refuses an unknown credential and leaves no liveness record', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    const result = yield* run(dir, ['ping', '--noguide'], {
      ARISTOTELES_TOKEN: 'run.' + 'a'.repeat(32) + '.' + 'b'.repeat(64),
    })
    expect(result.status).toBe(1)
    expect(result.err).toContain('RetiredSession')
    expect(readLivenessRecords(dir, name).size).toBe(0)
  }))))

test('work ping refuses extra arguments and flags without touching liveness', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    for (const args of [
      ['ping', 'extra', '--noguide'],
      ['ping', 'one', 'two', '--noguide'],
      ['ping', '--on=1', '--noguide'],
      ['ping', '--why=now', '--noguide'],
    ]) {
      const result = yield* run(dir, args, { ARISTOTELES_TOKEN: token })
      expect(result.status, args.join(' ')).toBe(1)
      expect(result.err, args.join(' ')).toContain('InvalidInput')
    }
    expect(readLivenessRecords(dir, name).size).toBe(0)
  }))))

test('work ping refuses with Unavailable when the liveness record cannot be written', () =>
  withJournal((path) => withStaff(path, ({ dir, journal }) => Effect.gen(function* () {
    mkdirSync(join(path, 'liveness', runKey + '.json'), { recursive: true })
    const beforeEvents = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    const result = yield* run(dir, ['ping', '--noguide'], { ARISTOTELES_TOKEN: token })
    expect(result.status).toBe(1)
    expect(result.err).toContain('Unavailable')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(beforeEvents)
  }))))

test('a staff CLI act succeeds when the liveness record cannot be written', () =>
  withJournal((path) => withStaff(path, ({ dir }) => Effect.gen(function* () {
    mkdirSync(join(path, 'liveness', runKey + '.json'), { recursive: true })
    const result = yield* run(dir, ['status', '--noguide'], { ARISTOTELES_TOKEN: token })
    expect({ status: result.status, err: result.err }).toEqual({ status: 0, err: '' })
  }))))
