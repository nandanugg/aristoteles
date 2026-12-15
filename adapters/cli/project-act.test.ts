import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import { observeActivation } from '../../core/actions/project-activation.ts'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import {
  Direction, ProposalKey, Rationale, ReadPosition, RelayedActKey, StaffSessionKey, TokenCount,
  refuse, staffedIn, type Of, type Project,
} from '../../core/schema/project.ts'
import { currentHost, digest, runArea, type Journal } from '../../core/services/project.ts'
import {
  create, open, session, staff, startFixtureSession, startSession, TEST_PROJECT, withJournal,
} from '../../src/store/project.probe.ts'
import { cliProposal, direction } from '../../src/store/proposal.probe.ts'
import { resumeProjectActivation, type ActivationOperations } from '../live/activation.ts'
import { projectActCommand } from './commands/project.ts'
import { runProjectCli } from './project.ts'

const why = (text: string) => Rationale.make(text)
const actKey = (name: string) => RelayedActKey.make('act:' + name)
const directionNamed = (name: string) => Schema.decodeUnknownSync(Direction)({ ...direction, name })

const run = (
  path: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
  activation?: Parameters<typeof runProjectCli>[1]['activation'],
) => {
  const out: string[] = []
  const err: string[] = []
  return Effect.promise(() => runProjectCli(args, {
    cwd: dirname(dirname(path)), env, activation,
    out: (line) => out.push(line), err: (line) => err.push(line),
  })).pipe(Effect.map((status) => ({ status, out: out.join('\n'), err: err.join('\n') })))
}

const hostEnv = (path: string): Readonly<Record<string, string | undefined>> => {
  const dir = dirname(dirname(path))
  const suffix = session.key.slice('session:'.length)
  const token = 'run.' + suffix + '.' + '9'.repeat(64)
  const area = runArea(dir, TEST_PROJECT)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, suffix + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key: session.key },
    verifier: digest(token), proof: digest(token),
  }))
  writeFileSync(currentHost(dir, TEST_PROJECT), JSON.stringify({ key: session.key, address: session.address }))
  return {
    ARISTOTELES_TOKEN: token,
    TMUX_PANE: session.address._tag === 'Pane' ? session.address.id : '%2',
  }
}

const rollbackOperations = (
  journal: Journal,
  onReconcile: (project: Project) => ActivationOperations['reconcile'],
): ActivationOperations => {
  const unused = () => Effect.fail(refuse('Unavailable', Rationale.make('Unexpected activation step.')))
  return {
    activate: unused,
    reserve: unused,
    mark: unused(),
    spawn: unused(),
    acknowledge: unused,
    rollback: (reason) => Effect.flatMap(readOpenProject(journal), (project) =>
      observeActivation(journal, project, { line: 'Project', from: 'Activating', move: 'back', input: { why: reason } })),
    restore: Effect.void,
    reconcile: Effect.flatMap(readOpenProject(journal), onReconcile),
  }
}

const submitOnboardingDirection = (
  journal: Journal, project: Project, key: Of<typeof ProposalKey>, name: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const value = directionNamed(name)
  const drafted = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  return (yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })).state
})

const hostIn = (journal: Journal, project: Project, yaml: unknown) => {
  const host = project.sessions.get(session.key)
  if (host?._tag !== 'Live') throw new Error('Expected the live onboarding host session')
  return projectActCommand(journal, project.read, Bun.YAML.stringify(yaml)).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: host } as const) }),
  )
}

test('the CLI refuses the removed act accept, decline and withdraw commands', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const before = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    for (const [act, args] of [
      ['accept', ['act', 'accept', 'act:gone', '--on=' + opened.state.read]],
      ['decline', ['act', 'decline', 'act:gone', '--on=' + opened.state.read, '--why=Not now.']],
      ['withdraw', ['act', 'withdraw', 'act:gone', '--on=' + opened.state.read, '--why=Moot.']],
    ] as const) {
      const result = yield* run(path, args)
      expect({ act, status: result.status }).toEqual({ act, status: 1 })
      expect(result.err).toContain('InvalidInput')
    }
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before)
  }))),
))

test('the CLI relays Remove and Start acts on onboarding proposals', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const firstKey = ProposalKey.make('proposal:first-direction')
    const secondKey = ProposalKey.make('proposal:second-direction')
    const withFirst = yield* submitOnboardingDirection(journal, opened.state, firstKey, 'First direction')
    const withBoth = yield* submitOnboardingDirection(journal, withFirst, secondKey, 'Second direction')
    const current = (yield* startFixtureSession(journal, withBoth, session)).state

    const remove = yield* hostIn(journal, current, {
      key: actKey('remove'), words: 'The owner removed the second direction.',
      move: { _tag: 'Remove', proposal: secondKey, why: why('It duplicates the first.') },
    })
    expect(remove.state.proposals.get(secondKey)?.phase._tag).toBe('Removed')
    expect(remove.state.proposals.get(firstKey)?.phase._tag).toBe('WaitingForOwner')
    expect(remove.state.acts.get(actKey('remove'))?.phase).toEqual({
      _tag: 'Applied', in: remove.following[0]!.number,
    })

    const started = yield* hostIn(journal, remove.state, {
      key: actKey('start'), words: 'The owner accepted the drafts and started the project.',
      move: { _tag: 'Start' },
    })
    expect(started.state.acts.get(actKey('start'))?.phase._tag).toBe('Applied')
    expect(started.state.proposals.get(firstKey)?.phase._tag).toBe('Accepted')
    expect(started.state.phase._tag).toBe('Activating')
  }))),
))

test('the CLI requires a risk judgement on a proposal review file', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* create(journal)
    const dir = dirname(dirname(path))
    const file = join(dir, 'review.yaml')
    const before = (yield* journal.eventsAfter(ReadPosition.make(0))).length
    writeFileSync(file, Bun.YAML.stringify({ findings: { outcomes: [], notes: [] } }))
    const missing = yield* run(path, ['review', 'proposal:missing', '--on=1', '--file=review.yaml'])
    expect(missing.status).toBe(1)
    expect(missing.err).toContain('InvalidInput')
    writeFileSync(file, Bun.YAML.stringify({
      findings: { outcomes: [], notes: [] }, risk: { _tag: 'Minor' },
    }))
    const minor = yield* run(path, ['review', 'proposal:missing', '--on=1', '--file=review.yaml'])
    expect(minor.status).toBe(1)
    expect(minor.err).not.toContain('InvalidInput')
    expect(minor.err).toContain('RetiredSession')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before)
  }))),
))

test('work act relay records Usage tokens for an ended session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const endedKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    const started = (yield* startSession(journal, opened.state, {
      key: endedKey, staff: staff.key, address: session.address, staffedIn: staffedIn(opened.state),
    })).state
    const ended = (yield* observeSession(journal, started, endedKey, 'Ended', { _tag: 'NotReported' })).state
    const live = (yield* startFixtureSession(journal, ended, session)).state
    const dir = dirname(dirname(path))
    writeFileSync(join(dir, 'usage.yaml'), Bun.YAML.stringify({
      key: actKey('usage'),
      words: 'The owner reported 420 tokens for the ended session.',
      move: { _tag: 'Usage', session: endedKey, tokens: 420 },
    }))
    const relayed = yield* run(path, ['act', 'relay', '--on=' + live.read, '--file=usage.yaml'], hostEnv(path))
    expect(relayed.status).toBe(0)
    const after = yield* readOpenProject(journal)
    expect(after.acts.get(actKey('usage'))?.phase._tag).toBe('Applied')
    expect(after.sessions.get(endedKey)).toMatchObject({
      _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(420) },
    })
  }))),
))

test('work act relay runs activation recovery after committing an Activation act', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const withDirection = yield* submitOnboardingDirection(
      journal, opened.state, ProposalKey.make('proposal:activation-dir'), 'Activation direction',
    )
    const current = (yield* startFixtureSession(journal, withDirection, session)).state
    const activating = (yield* hostIn(journal, current, {
      key: actKey('start-activation'), words: 'The owner accepted the drafts and started activation.',
      move: { _tag: 'Start' },
    })).state
    const dir = dirname(dirname(path))
    writeFileSync(join(dir, 'rollback.yaml'), Bun.YAML.stringify({
      key: actKey('activation-rollback'),
      words: 'The owner canceled activation.',
      move: { _tag: 'Activation', step: 'Rollback' },
    }))
    const steps: string[] = []
    const relayed = yield* run(
      path,
      ['act', 'relay', '--on=' + activating.read, '--file=rollback.yaml'],
      hostEnv(path),
      (target, action) => {
        steps.push(action)
        return resumeProjectActivation(target, rollbackOperations(target, (project) =>
          observeActivation(target, project, { line: 'Project', from: 'RollingBack', move: 'back', input: {} })), action)
      },
    )
    expect(relayed.status).toBe(0)
    expect(steps).toEqual(['rollback'])
    const after = yield* readOpenProject(journal)
    expect(after.acts.get(actKey('activation-rollback'))?.phase._tag).toBe('Applied')
    expect(after.phase._tag).toBe('Onboarding')
  }))),
))

test('a crash after the Activation relay commit is recovered by relaying the same step again', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const withDirection = yield* submitOnboardingDirection(
      journal, opened.state, ProposalKey.make('proposal:crash-dir'), 'Crash recovery direction',
    )
    const current = (yield* startFixtureSession(journal, withDirection, session)).state
    const activating = (yield* hostIn(journal, current, {
      key: actKey('start-crash'), words: 'The owner accepted the drafts and started activation.',
      move: { _tag: 'Start' },
    })).state
    const dir = dirname(dirname(path))
    const env = hostEnv(path)
    let attempts = 0
    const activation: Parameters<typeof runProjectCli>[1]['activation'] = (target, action) =>
      resumeProjectActivation(target, rollbackOperations(target, (project) => {
        attempts += 1
        if (attempts === 1)
          return Effect.fail(refuse('Unavailable', Rationale.make('Activation crashed before completing rollback.')))
        return observeActivation(target, project, { line: 'Project', from: 'RollingBack', move: 'back', input: {} })
      }), action)

    writeFileSync(join(dir, 'rollback-first.yaml'), Bun.YAML.stringify({
      key: actKey('rollback-crash'),
      words: 'The owner canceled activation.',
      move: { _tag: 'Activation', step: 'Rollback' },
    }))
    const crashed = yield* run(
      path, ['act', 'relay', '--on=' + activating.read, '--file=rollback-first.yaml'], env, activation,
    )
    expect(crashed.status).toBe(1)
    expect(crashed.err).toContain('Unavailable')
    const midway = yield* readOpenProject(journal)
    expect(midway.acts.get(actKey('rollback-crash'))?.phase._tag).toBe('Applied')
    expect(midway.phase._tag).toBe('RollingBack')

    writeFileSync(join(dir, 'rollback-retry.yaml'), Bun.YAML.stringify({
      key: actKey('rollback-retry'),
      words: 'The owner retried activation rollback after the crash.',
      move: { _tag: 'Activation', step: 'Rollback' },
    }))
    const recovered = yield* run(
      path, ['act', 'relay', '--on=' + midway.read, '--file=rollback-retry.yaml'], env, activation,
    )
    expect(recovered.status).toBe(0)
    const finished = yield* readOpenProject(journal)
    expect(finished.acts.get(actKey('rollback-retry'))?.phase._tag).toBe('Applied')
    expect(finished.phase._tag).toBe('Onboarding')
  }))),
))
