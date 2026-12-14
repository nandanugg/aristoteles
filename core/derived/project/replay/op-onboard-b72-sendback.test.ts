// B72: the owner's send back is one act, whether given on the page or relayed by the host.
// A relayed SendBack reaches any proposal waiting for the owner, not only a Fix, and the host
// does it during onboarding too. The host revises the same proposal and never opens a duplicate
// direction.
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { projectActCommand } from '../../../../adapters/cli/commands/project.ts'
import { openPageProject } from '../../../../adapters/web/app/project-state.ts'
import { projectSnapshot } from '../../../../adapters/web/project.ts'
import { Authority } from '../../../actions/project.ts'
import {
  Direction, Name, ProposalKey, Rationale, RelayedActKey, aiStaffOf, hostRole, latestSession,
  relayedRisk, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import {
  create, open, session, startFixtureSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { cliProposal, direction } from '../../../../src/store/proposal.probe.ts'
import { onboardingProposals } from '../onboarding-step.ts'

const directionKey = ProposalKey.make('proposal:onboarding-direction-change')
const actKey = RelayedActKey.make('act:onboarding-sendback')
const line = { line: 'Proposal', key: directionKey } as const
const why = Rationale.make('Say less about the tests.')
const revised = (name: string, brief: string) =>
  Schema.decodeUnknownSync(Direction)({ ...direction, name: Name.make(name), brief })

// Draft the direction and submit it. An onboarding proposal goes straight to the owner: the
// host drafts the first set, and no fresh child reviews it.
const submitDirection = (journal: Journal, project: Project, value: Direction) => Effect.gen(function* () {
  const drafted = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  return (yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })).state
})
// A revised draft submits on the same proposal key; it never opens a second direction.
const resubmitDirection = (journal: Journal, project: Project, value: Direction) =>
  Effect.map(cliProposal(journal, project, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } }),
    ({ state }) => state)

test('a relayed send back revises an onboarding direction on its own proposal', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = (yield* create(journal)).state
    const project = (yield* startFixtureSession(journal, created, session)).state
    expect(project.phase._tag).toBe('Onboarding')
    // The onboarding relay reads the host staff's latest session directly; the shared
    // hostSession read stays undefined before activation.
    const staff = aiStaffOf(project, hostRole(project).key)
    const host = staff && latestSession(project, staff)
    expect(host).toMatchObject({ _tag: 'Live', key: session.key })
    if (host?._tag !== 'Live') throw new Error('Expected the live onboarding host')

    const waiting = yield* submitDirection(journal, project, revised('B72 direction', 'A first direction.'))
    expect(waiting.proposals.get(directionKey)?.phase).toMatchObject({ _tag: 'WaitingForOwner' })

    const move = { _tag: 'SendBack' as const, proposal: directionKey, why }
    expect(relayedRisk(move)).toEqual({ _tag: 'Direct' })
    const relayed = yield* projectActCommand(journal, 'relay', undefined, waiting.read, Bun.YAML.stringify({
      key: actKey, words: 'The owner asked for less about the tests.', move,
    })).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Host', session: host } as const),
    }))
    expect(relayed.state.phase._tag).toBe('Onboarding')
    expect(relayed.state.acts.get(actKey)?.phase).toMatchObject({ _tag: 'Applied' })
    expect(relayed.following.map(({ line: moved, move: name }) => [moved, name]))
      .toEqual([['Proposal', 'sendBack']])
    expect(relayed.state.proposals.get(directionKey)).toMatchObject({
      phase: { _tag: 'Drafting', feedback: { _tag: 'Owner', why } }, key: directionKey,
    })

    // The host revises the same proposal rather than opening a second direction.
    const revisedState = yield* resubmitDirection(journal, relayed.state, revised('B72 direction', 'A shorter direction.'))
    const revisedProposal = revisedState.proposals.get(directionKey)
    expect(revisedProposal?.phase).toMatchObject({ _tag: 'WaitingForOwner' })
    expect(revisedProposal?.subject.value).toEqual(revised('B72 direction', 'A shorter direction.'))

    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const shown = onboardingProposals(page.current()!, 'Direction')
    // The change is exactly one pending card; onboarding has no accepted direction yet.
    expect(shown.filter(({ key }) => key === directionKey)).toHaveLength(1)
    expect(shown.filter(({ phase }) => phase._tag !== 'Accepted')).toHaveLength(1)
    expect(shown.filter(({ phase }) => phase._tag === 'Accepted')).toEqual([])
    expect([...page.current()!.proposals.values()].filter(({ phase }) => phase._tag === 'Accepted')).toEqual([])
  })))),
  30_000,
)
