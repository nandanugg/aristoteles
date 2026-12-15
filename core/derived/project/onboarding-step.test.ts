import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { onboardingSteps } from './onboarding-step.ts'
import { create, open, withJournal } from '../../../src/store/project.probe.ts'
import { ProposalKey, type Project } from '../../schema/project.ts'
import { cliProposal } from '../../../src/store/proposal.probe.ts'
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
