// B72: the owner's send back is one act, whether given on the page or relayed by the host.
// A relayed SendBack reaches any proposal waiting for the owner, not only a Fix. The host
// revises the same proposal and never opens a duplicate direction.
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { projectActCommand } from '../../../../adapters/cli/commands/project.ts'
import { openPageProject } from '../../../../adapters/web/app/project-state.ts'
import { projectSnapshot } from '../../../../adapters/web/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { Authority } from '../../../actions/project.ts'
import {
  Direction, Name, ProposalKey, Rationale, RelayedActKey, boundHostSession, relayedRisk,
  type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import {
  create, open, startFixtureSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence } from '../../../../src/store/proposal.probe.ts'
import { activateTasks } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { onboardingProposals } from '../onboarding-step.ts'

const directionKey = ProposalKey.make('proposal:onboarding-direction-change')
const actKey = RelayedActKey.make('act:onboarding-sendback')
const line = { line: 'Proposal', key: directionKey } as const
const why = Rationale.make('Say less about the tests.')
const revised = (name: string, text: string) =>
  Schema.decodeUnknownSync(Direction)({ ...direction, name: Name.make(name), text })

// Submit a Drafting onboarding direction and let the bound host review it. After activation
// a direction still has a fresh review; only an onboarding-phase draft waits direct.
const submitDirection = (journal: Journal, project: Project, value: Direction) => Effect.gen(function* () {
  const drafted = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  return yield* reviewDirection(journal, drafted.state, value)
})
const reviewDirection = (journal: Journal, project: Project, value: Direction) => Effect.gen(function* () {
  const submitted = yield* cliProposal(journal, project, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(directionKey)
  const host = boundHostSession(submitted.state)
  if (!proposal || !host) throw new Error('Expected a direction and the bound host')
  const assigned = yield* assignProposalReview(journal, proposal, host, submitted.state.read)
  const phase = assigned.state.proposals.get(directionKey)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the host to own the direction review')
  return (yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Direction') } },
  { _tag: 'Review', session: host, ...line, queuedIn: phase.assignment.queuedIn })).state
})

test('a relayed send back revises an onboarding direction on its own proposal', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activateTasks(journal, (yield* create(journal)).state)
    const started = (yield* startWork(journal, active)).state
    const project = (yield* startFixtureSession(journal, started)).state
    const host = boundHostSession(project)
    if (!host) throw new Error('Expected the bound host')

    const waiting = yield* submitDirection(journal, project, revised('B72 direction', 'A first direction.'))
    expect(waiting.proposals.get(directionKey)?.phase).toMatchObject({ _tag: 'WaitingForOwner' })

    const move = { _tag: 'SendBack' as const, proposal: directionKey, why }
    expect(relayedRisk(move)).toEqual({ _tag: 'Direct' })
    const relayed = yield* projectActCommand(journal, 'relay', undefined, waiting.read, Bun.YAML.stringify({
      key: actKey, words: 'The owner asked for less about the tests.', move,
    })).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Host', session: host } as const),
    }))
    expect(relayed.state.acts.get(actKey)?.phase).toMatchObject({ _tag: 'Applied' })
    expect(relayed.following.map(({ line: moved, move: name }) => [moved, name]))
      .toEqual([['Proposal', 'sendBack']])
    expect(relayed.state.proposals.get(directionKey)).toMatchObject({
      phase: { _tag: 'Drafting', feedback: { _tag: 'Owner', why } }, key: directionKey,
    })

    // The host revises the same proposal rather than opening a second direction.
    const revisedState = yield* reviewDirection(journal, relayed.state, revised('B72 direction', 'A shorter direction.'))
    const revisedProposal = revisedState.proposals.get(directionKey)
    expect(revisedProposal?.phase).toMatchObject({ _tag: 'WaitingForOwner' })
    expect(revisedProposal?.subject.value).toEqual(revised('B72 direction', 'A shorter direction.'))

    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const shown = onboardingProposals(page.current()!, 'Direction')
    // The accepted activation direction remains history; the change is exactly one waiting card.
    expect(shown.filter(({ key }) => key === directionKey)).toHaveLength(1)
    expect(shown.filter(({ phase }) => phase._tag !== 'Accepted')).toHaveLength(1)
    expect(shown.filter(({ subject }) => subject.value._tag === 'Direction' &&
      subject.value.name === Name.make('B72 direction'))).toHaveLength(1)
  })))),
  30_000,
)
