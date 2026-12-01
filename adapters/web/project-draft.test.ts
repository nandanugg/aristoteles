import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { staffingPlanOf } from '../../core/derived/project/staffing.ts'
import { proposalActions } from '../../core/derived/project/review.ts'
import {
  ProposalKey, ReviewFacts, StaffingPlan, hostRole, staffOf, staffedIn, type Project,
} from '../../core/schema/project.ts'
import { create, open, session, startSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, evidence } from '../../src/store/proposal.probe.ts'
import { onboardingProposals } from './app/project-onboarding.ts'

// The owner sends a staffing change; the host's review breaks on one finding. The engine sends
// the proposal back to Drafting, and the owner's onboarding screen must still show the draft with
// the finding and the move that sends it to the host again.
const seed = (path: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const opened = yield* create(journal)
  const host = staffOf(opened.state, hostRole(opened.state).key)
  if (!host) return yield* Effect.die('no host staff')
  yield* startSession(journal, opened.state, {
    key: session.key, staff: host.key, pane: session.pane, staffedIn: staffedIn(opened.state),
  })
  const project = yield* readOpenProject(journal)
  const value = { ...Schema.encodeSync(StaffingPlan)(staffingPlanOf(project)), _tag: 'Staffing' as const }
  const key = ProposalKey.make('proposal:draft-staffing')
  const line = { line: 'Proposal' as const, key }
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
  })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const changed = submitted.state.proposals.get(key)
  if (!changed) return yield* Effect.die('no staffing draft')
  const assigned = yield* assignProposalReview(journal, changed, session, submitted.state.read)
  const facts = Schema.decodeUnknownSync(ReviewFacts)({
    ...evidence('Holds', 'Staffing'),
    findings: [{
      text: 'Two staff share one subscription.',
      evidence: { _tag: 'Quote', file: 'proposal.json', lines: { first: 2, last: 2 }, text: JSON.stringify('Staffing') },
    }],
  })
  yield* cliProposal(journal, assigned.state, { ...line, move: 'review', input: { facts } },
    { _tag: 'Review', session, ...line, queuedIn: changed.changedIn })
  return yield* readOpenProject(journal)
})))

test('a broken staffing review leaves the owner draft on the onboarding screen', () => withJournal(async (path) => {
  const project: Project = await seed(path)
  const shown = onboardingProposals(project)
  expect(shown.map(({ key }) => String(key))).toEqual(['proposal:draft-staffing'])
  const draft = shown[0]!
  expect(draft.phase._tag).toBe('Drafting')
  if (draft.phase._tag !== 'Drafting' || draft.phase.feedback._tag !== 'Review')
    throw new Error('the draft must keep the host review facts')
  expect(draft.phase.feedback.facts.findings.map(({ text }) => String(text)))
    .toEqual(['Two staff share one subscription.'])
  // The owner proposed the change, so the card can offer the line's own submit move.
  expect(draft.proposer._tag).toBe('Human')
  expect(proposalActions(draft).map(({ move }) => move)).toContain('submit')
}))
