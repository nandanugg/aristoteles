import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import {
  Direction, ProposalKey, Rationale, ReadPosition, RelayedActKey,
  type Of, type Project,
} from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import {
  create, open, session, startFixtureSession, withJournal,
} from '../../src/store/project.probe.ts'
import { cliProposal, direction } from '../../src/store/proposal.probe.ts'
import { projectActCommand } from './commands/project.ts'
import { runProjectCli } from './project.ts'

const why = (text: string) => Rationale.make(text)
const actKey = (name: string) => RelayedActKey.make('act:' + name)
const directionNamed = (name: string) => Schema.decodeUnknownSync(Direction)({ ...direction, name })

const run = (path: string, args: readonly string[], env: Readonly<Record<string, string | undefined>> = {}) => {
  const out: string[] = []
  const err: string[] = []
  return Effect.promise(() => runProjectCli(args, {
    cwd: dirname(dirname(path)), env, isTTY: true,
    out: (line) => out.push(line), err: (line) => err.push(line),
  })).pipe(Effect.map((status) => ({ status, out: out.join('\n'), err: err.join('\n') })))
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
  return projectActCommand(journal, 'relay', undefined, project.read, Bun.YAML.stringify(yaml)).pipe(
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
    writeFileSync(file, Bun.YAML.stringify({ facts: { outcomes: [], findings: [] } }))
    const missing = yield* run(path, ['review', 'proposal:missing', '--on=1', '--file=review.yaml'])
    expect(missing.status).toBe(1)
    expect(missing.err).toContain('InvalidInput')
    writeFileSync(file, Bun.YAML.stringify({
      facts: { outcomes: [], findings: [] }, risk: { _tag: 'Minor' },
    }))
    const minor = yield* run(path, ['review', 'proposal:missing', '--on=1', '--file=review.yaml'])
    expect(minor.status).toBe(1)
    expect(minor.err).not.toContain('InvalidInput')
    expect(minor.err).toContain('RetiredSession')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before)
  }))),
))
