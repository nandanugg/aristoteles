import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { Authority } from '../../../core/actions/project.ts'
import { observeSession, readOpenProject } from '../../../core/actions/staff-session.ts'
import { AttemptNumber, Direction, Rationale, StaffSessionKey, TaskKey, staffedIn, unsettledAttempt, type Of } from '../../../core/schema/project.ts'
import { digest, type Journal } from '../../../core/services/project.ts'
import { create, open, ownerInput, pipeline, session, staffInput, startFixtureSession, startSession, withJournal } from '../../../src/store/project.probe.ts'
import { acceptSettings, settingsValue } from '../../../src/store/proposal.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection, taskKey, toWorking } from '../../../src/store/task.probe.ts'
import { bootstrapSocket } from '../../live/bootstrap.ts'
import { liveTaskCommands } from '../../live/task-commands.ts'
import { projectReportCommand } from './project.ts'
import { runProjectCli } from '../project.ts'

const replacementKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const partKey = TaskKey.make('task:part')

const mux = (dir: string, ...args: string[]) => {
  const env = { ...process.env }
  for (const key of ['TMUX', 'TMUX_PANE', 'TMUX_SOCKET']) delete env[key]
  return Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args], { env })
}

const mountStaffRun = (dir: string, path: string, key: Of<typeof StaffSessionKey>) => {
  const runKey = String(key).slice('session:'.length)
  const token = 'run.' + runKey + '.' + '5'.repeat(64)
  const area = join(path, 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key },
    verifier: digest(token), proof: digest('test'),
  }))
  expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + runKey, 'sleep', '60').exitCode).toBe(0)
  return { token, kill: () => { mux(dir, 'kill-server') } }
}

const workingPart = (journal: Journal, settings?: Parameters<typeof acceptSettings>[2]) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = yield* activateTasks(journal, opened.state, promptDirection)
  const live = yield* startFixtureSession(journal, started)
  const configured = settings ? yield* acceptSettings(journal, live.state, settings) : live.state
  const { key, ...draft } = draftFor(configured)
  const split = (yield* ownerInput(journal, {
    line: 'Task', key, read: configured.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: {
        why: 'Work the part under its sender.',
        reviewFit: 'One review covers the part.',
        parts: [{
          task: partKey, name: 'Part one',
          summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
          brief: 'Complete the part.', stage: 'Write', order: { _tag: 'Independent' as const },
          reviewer: pipeline.key, labels: [], artifact: { _tag: 'None' as const },
          why: 'This part fits one attempt.',
        }],
      },
    },
  })).state
  return (yield* staffInput(journal, { line: 'Task', key: partKey, read: split.read, move: 'next', input: {} })).state
})

const crashedThenPickedUp = (journal: Journal) => Effect.gen(function* () {
  const working = yield* toWorking(journal)
  const ended = yield* observeSession(journal, working.state, session.key, 'Ended')
  const started = yield* startSession(journal, ended.state, {
    key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(ended.state),
  })
  const replacement = started.state.sessions.get(replacementKey)
  if (replacement?._tag !== 'Live') throw new Error('Expected a live replacement session')
  const picked = yield* staffInput(journal, {
    line: 'Task', key: taskKey, read: started.state.read, move: 'next', input: {},
  }, replacement)
  return { read: picked.state.read, replacement }
})

test('the CLI drop command with --file settles an unsettled dropped task and exits 0', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* workingPart(journal, settingsValue(0))
    const requested = (yield* staffInput(journal, {
      read: working.read, line: 'Task', key: partKey, move: 'drop',
      input: { why: Rationale.make('The task is no longer needed.') },
    })).state
    const dropped = (yield* observeSession(journal, requested, session.key, 'Ended')).state
    const before = dropped.tasks.get(partKey)
    if (before?.phase._tag !== 'Dropped' || unsettledAttempt(before) !== AttemptNumber.make(1))
      throw new Error('Expected an unsettled dropped task')
    const restarted = (yield* startSession(journal, dropped, {
      key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(dropped),
    })).state

    const dir = dirname(dirname(path))
    const foundFile = join(dir, 'found.yaml')
    writeFileSync(foundFile, Bun.YAML.stringify({ _tag: 'Finished', evidence: [artifactQuote] }))
    const { token, kill } = mountStaffRun(dir, path, replacementKey)
    const out: string[] = []
    const err: string[] = []
    try {
      const status = yield* Effect.promise(() => runProjectCli(
        ['drop', partKey, '--on=' + restarted.read, '--file=' + foundFile, '--noguide'],
        {
          cwd: dir, env: { ARISTOTELES_TOKEN: token },
          out: (line) => out.push(line), err: (line) => err.push(line),
        },
      ))
      expect(status).toBe(0)
      expect(err).toEqual([])
    } finally { kill() }
    const after = yield* readOpenProject(journal)
    const settled = after.tasks.get(partKey)!
    expect(settled.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(settled)).toBeUndefined()
  }))),
))

test('projectReportCommand refuses task report YAML whose found omits evidence with InvalidInput', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { read, replacement } = yield* crashedThenPickedUp(journal)
    const yaml = 'attempt: 2\nanswer: Observed the earlier attempt.\nfound:\n  _tag: Finished\n'
    const refused = yield* Effect.result(projectReportCommand(journal, taskKey, read, yaml).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff' as const, session: replacement }) }),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  }))),
))

test('projectReportCommand refuses Working-phase raise YAML whose found omits evidence with InvalidInput', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { read, replacement } = yield* crashedThenPickedUp(journal)
    const yaml = [
      'attempt: 2',
      'reason: TooBig',
      'evidence:',
      '  - source: { _tag: None }',
      '    observed: { _tag: Quote, file: output, lines: { first: 1, last: 1 }, text: "7" }',
      'found:',
      '  _tag: Partly',
      '',
    ].join('\n')
    const refused = yield* Effect.result(projectReportCommand(journal, taskKey, read, yaml).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff' as const, session: replacement }) }),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  }))),
))

test('the CLI drop command with --file on a started ReadyToReview task commits Dropped with the decoded finding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* workingPart(journal)
    const reported = (yield* staffInput(journal, {
      line: 'Task', key: partKey, read: working.read, move: 'next',
      input: { attempt: 1, answer: 'The artifact already stands.' },
    })).state
    const dir = dirname(dirname(path))
    const foundFile = join(dir, 'found.yaml')
    writeFileSync(foundFile, Bun.YAML.stringify({ _tag: 'Finished', evidence: [artifactQuote] }))
    const { token, kill } = mountStaffRun(dir, path, session.key)
    const out: string[] = []
    const err: string[] = []
    try {
      const status = yield* Effect.promise(() => runProjectCli(
        ['drop', partKey, '--on=' + reported.read, '--why=The result is enough.', '--file=' + foundFile, '--noguide'],
        {
          cwd: dir, env: { ARISTOTELES_TOKEN: token },
          out: (line) => out.push(line), err: (line) => err.push(line),
        },
      ))
      expect(status).toBe(0)
      expect(err).toEqual([])
    } finally { kill() }
    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(partKey)?.phase).toMatchObject({
      _tag: 'Dropped', found: { _tag: 'Finished', evidence: [artifactQuote] },
    })
  }))),
))

test('the CLI drop command refuses the owner shell with WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const reported = (yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: working.read, move: 'next',
      input: { attempt: 1, answer: 'The artifact already stands.' },
    })).state
    const dir = dirname(dirname(path))
    const foundFile = join(dir, 'found.yaml')
    writeFileSync(foundFile, Bun.YAML.stringify({ _tag: 'Finished', evidence: [artifactQuote] }))
    const out: string[] = []
    const err: string[] = []
    const status = yield* Effect.promise(() => runProjectCli(
      ['drop', taskKey, '--on=' + reported.read, '--why=The result is enough.', '--file=' + foundFile, '--noguide'],
      {
        cwd: dir, env: {},
        out: (line) => out.push(line), err: (line) => err.push(line),
      },
    ))
    expect(status).toBe(1)
    expect(err.join('\n')).toContain('WrongActor')
    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
  }))),
))

const markerDirection: Direction = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      { ...standard.rules[0]! },
      {
        _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
        verification: { _tag: 'Command' as const, text: 'cat marker' },
        knownBreaks: [],
        examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
      },
    ],
  })),
})

test('projectReportCommand without a files field runs the task’s command rules into Reviewing', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, markerDirection)
    yield* projectReportCommand(
      journal, String(taskKey), working.state.read,
      'attempt: 1\nanswer: VM a has 3 cores.\n', liveTaskCommands(directory),
    ).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session } as const) }))
    const after = yield* readOpenProject(journal)
    const phase = after.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Reviewing') throw new Error('Expected the report’s commands to open the review')
    expect(phase.outcomes[0]?.evidence).toMatchObject({ observed: { _tag: 'CommandOutput', stdout: '3' } })
  }))),
), 30_000)
