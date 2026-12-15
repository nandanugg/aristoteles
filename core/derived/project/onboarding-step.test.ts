import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { onboardingProposals, onboardingSteps } from './onboarding-step.ts'
import { create, open, withJournal } from '../../../src/store/project.probe.ts'
import { Direction, Name, ProposalKey, Rationale, type Project } from '../../schema/project.ts'
import { cliProposal, direction } from '../../../src/store/proposal.probe.ts'
import { promptDirection } from '../../../src/store/task.probe.ts'

const steps = (project: Project) => onboardingSteps(project)

test('the directions step stays open until a direction is submitted', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    expect(steps(created.state)).toEqual({
      steps: ['Direction', 'Role', 'Staffing', 'Activation'],
      settled: ['Role', 'Staffing'],
      open: ['Direction'],
    })
    const key = ProposalKey.make('proposal:onboarding-direction')
    const drafted = yield* cliProposal(journal, created.state, {
      line: 'Proposal', key, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, value: promptDirection, previous: { _tag: 'None' } },
    })
    const submitted = yield* cliProposal(journal, drafted.state, {
      line: 'Proposal', key, move: 'submit', input: { value: promptDirection },
    })
    expect(steps(submitted.state)).toEqual({
      steps: ['Direction', 'Role', 'Staffing', 'Activation'],
      settled: ['Direction', 'Role', 'Staffing'],
      open: ['Direction', 'Role', 'Staffing', 'Activation'],
    })
  })))))

test('resubmitting a sent-back onboarding direction updates its own proposal to one pending card', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const key = ProposalKey.make('proposal:onboarding-direction-change')
    const line = { line: 'Proposal', key } as const
    const initial = Schema.decodeUnknownSync(Direction)({
      ...direction, name: Name.make('Onboarding direction'), brief: 'A first direction.',
    })
    const revised = Schema.decodeUnknownSync(Direction)({
      ...direction, name: Name.make('Onboarding direction'), brief: 'A shorter direction.',
    })
    const drafted = yield* cliProposal(journal, created.state, {
      ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: initial },
    })
    const submitted = yield* cliProposal(journal, drafted.state, {
      ...line, move: 'submit', input: { value: initial },
    })
    const sentBack = yield* cliProposal(journal, submitted.state, {
      ...line, move: 'sendBack', input: { why: Rationale.make('Say less about the tests.') },
    })
    const resubmitted = yield* cliProposal(journal, sentBack.state, {
      ...line, move: 'submit', input: { value: revised },
    })
    const proposal = resubmitted.state.proposals.get(key)
    expect(proposal?.phase).toMatchObject({ _tag: 'WaitingForOwner' })
    expect(proposal?.subject.value).toEqual(revised)
    const shown = onboardingProposals(resubmitted.state, 'Direction')
    expect(shown.filter((item) => item.key === key)).toHaveLength(1)
    expect(shown.filter(({ phase }) => phase._tag !== 'Accepted')).toHaveLength(1)
    expect(shown.filter(({ phase }) => phase._tag === 'Accepted')).toEqual([])
    expect([...resubmitted.state.proposals.values()].filter(({ phase }) => phase._tag === 'Accepted')).toEqual([])
  })))))
