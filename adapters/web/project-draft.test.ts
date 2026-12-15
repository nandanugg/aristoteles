import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'

import { proposalActions } from '../../core/derived/project/review.ts'
import {
  ProposalKey, ReviewFindings, StaffingPlan, projectStaffing, type Project,
} from '../../core/schema/project.ts'
import { create, open, session, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, evidence, minorRisk } from '../../src/store/proposal.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { onboardingProposals } from '../../core/derived/project/onboarding-step.ts'

// The owner sends a staffing change after activation; the host's review breaks on one finding.
// The engine sends the proposal back to Drafting, and the owner's onboarding screen must still
// show the draft with the finding and the move that sends it to the host again.
const seed = (path: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const opened = yield* create(journal)
  yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
  const project = yield* readOpenProject(journal)
  const plan = projectStaffing(project)
  if (!plan) throw new Error('Expected accepted staffing')
  const value = { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' as const }
  const key = ProposalKey.make('proposal:draft-staffing')
  const line = { line: 'Proposal' as const, key }
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
  })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const changed = submitted.state.proposals.get(key)
  if (!changed) return yield* Effect.die('no staffing draft')
  const assigned = yield* assignProposalReview(journal, changed, session, submitted.state.read)
  const findings = Schema.decodeUnknownSync(ReviewFindings)({
    ...evidence('Holds', 'Staffing'),
    notes: [{
      text: 'Two staff share one subscription.',
      evidence: { _tag: 'Quote', file: 'proposal.json', lines: { first: 2, last: 2 }, text: JSON.stringify('Staffing') },
    }],
  })
  yield* cliProposal(journal, assigned.state, { ...line, move: 'review', input: { findings, risk: minorRisk } },
    { _tag: 'Review', session, ...line, queuedIn: changed.changedIn })
  return yield* readOpenProject(journal)
})))

test('a broken staffing review leaves the owner draft on the onboarding screen', () => withJournal(async (path) => {
  const project: Project = await seed(path)
  const shown = onboardingProposals(project, 'Staffing')
    .filter(({ key }) => String(key) === 'proposal:draft-staffing')
  expect(shown).toHaveLength(1)
  const draft = shown[0]!
  expect(draft.phase._tag).toBe('Drafting')
  if (draft.phase._tag !== 'Drafting' || draft.phase.feedback._tag !== 'Review')
    throw new Error('the draft must keep the host review findings')
  expect(draft.phase.feedback.findings.notes.map(({ text }) => String(text)))
    .toEqual(['Two staff share one subscription.'])
  // The owner proposed the change, so the card can offer the line's own submit move.
  expect(draft.proposer._tag).toBe('Human')
  expect(proposalActions(project, draft).map(({ move }) => move)).toContain('submit')
}))
