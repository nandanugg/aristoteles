import { Effect, Schema } from 'effect'
import { projectOnboard } from '../../adapters/cli/commands/project.ts'
import { Authority, type AuthenticatedActor } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import { staffedIn,
  Direction, hostRole, ProposalKey, ReviewFacts, Risk, proposalReviewRules, settings, staffOf,
  type ProposalValue, type Refusal, StaffSessionKey, type Of, type Project, StaffingPlan,
} from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import { startSession, host, pipeline, session, staff } from './project.probe.ts'
import { ownerAuthority } from './question.probe.ts'

export const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document',
  summary: 'Show the evidence', text: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  stages: [{ name: 'Write', role: host.key, reviewer: { _tag: 'Role', key: pipeline.key }, work: 'Write the document.', where: { _tag: 'Project' } }],
  standards: [{
    _tag: 'Standard', name: 'Evidence', text: 'Report what the tests show.', scope: { _tag: 'Everywhere' },
    rules: [{
      _tag: 'Rule', name: 'Tests pass', text: 'Run the tests.',
      verification: { _tag: 'Command', text: 'bun test' },
      knownBreaks: [], examples: { holds: [{ _tag: 'MadeUp', text: 'All tests pass.' }], breaks: [{ _tag: 'MadeUp', text: 'One test fails.' }] },
    }],
  }],
})
export const evidence = (
  verdict: 'Holds' | 'Breaks', kind: ProposalValue['_tag'] = 'Direction', risk?: Of<typeof Risk>,
): ReviewFacts => Schema.decodeUnknownSync(ReviewFacts)({
  outcomes: proposalReviewRules(kind, risk).map((criterion) => ({ _tag: verdict, criterion, evidence: {
    _tag: 'Quote', file: 'proposal.json', lines: { first: 2, last: 2 }, text: JSON.stringify(kind),
  } })), findings: [],
})
export const cliProposal = (
  journal: Journal, project: Project, input: unknown, auth: AuthenticatedActor = ownerAuthority,
  review?: Parameters<typeof projectOnboard>[3],
) => projectOnboard(journal, project.read, Bun.YAML.stringify(input), review).pipe(
  Effect.provideService(Authority, { actor: Effect.succeed(auth) }),
)
export const proposeStaffing = (
  journal: Journal, project: Project, plan: StaffingPlan, key: Of<typeof ProposalKey>,
) => cliProposal(journal, project, { line: 'Proposal', key, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } } })

export const settingsValue = (retryLimit: number, hostWait = 10): Of<typeof settings> =>
  Schema.decodeUnknownSync(settings)({ _tag: 'Settings', retryLimit, hostWait })

// A fixture drafts, submits and reviews a Settings proposal through the same checked path the
// page and CLI use, and leaves it waiting for the owner.
export const proposeSettings = (
  journal: Journal, project: Project, value: Of<typeof settings>, key = ProposalKey.make('proposal:settings-' + project.read),
): Effect.Effect<{ readonly state: Project; readonly key: Of<typeof ProposalKey> }, Refusal> => Effect.gen(function* () {
  const reviewer = staffOf(project, hostRole(project).key)
  const live = [...project.sessions.values()].find((item) => item._tag === 'Live' && item.staff === reviewer?.key)
  if (live?._tag !== 'Live') throw new Error('Missing host session for the settings review')
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing settings proposal')
  // An onboarding settings change goes straight to the owner; after activation a fresh child
  // still serves it.
  if (proposal.phase._tag === 'WaitingForOwner') return { state: submitted.state, key }
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Settings') } },
    { _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn })
  return { state: reviewed.state, key }
})

export const acceptSettings = (
  journal: Journal, project: Project, value: Of<typeof settings>,
): Effect.Effect<Project, Refusal> => Effect.gen(function* () {
  const proposed = yield* proposeSettings(journal, project, value)
  const line = { line: 'Proposal', key: proposed.key } as const
  yield* cliProposal(journal, proposed.state, { ...line, move: 'accept', input: {} })
  return yield* readOpenProject(journal)
})

// Earlier capacity fixtures now install staffing through the same proposal flow: onboarding
// submits it straight to the owner; a later staffing change still goes through its review.
export const acceptStaffing = (journal: Journal, project: Project, plan: StaffingPlan) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:staffing-' + project.read)
  const proposed = yield* proposeStaffing(journal, project, plan, key)
  const line = { line: 'Proposal', key } as const
  const staged = yield* cliProposal(journal, proposed.state, { ...line, move: 'submit', input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' }, risk: { _tag: 'None' } } })
  const proposal = staged.state.proposals.get(key)
  if (!proposal) throw new Error('Missing staffing proposal')
  if (proposal.phase._tag === 'WaitingForOwner') {
    yield* cliProposal(journal, staged.state, { ...line, move: 'accept', input: {} })
    return yield* readOpenProject(journal)
  }
  const existing = [...staged.state.sessions.values()].find((item) => item._tag === 'Live' && item.staff === staff.key)
  const started = existing?._tag === 'Live' ? staged.state : (yield* startSession(journal, staged.state, {
    key: StaffSessionKey.make('session:bootstrap-' + project.read), staff: staff.key, address: session.address, staffedIn: staffedIn(project),
  })).state
  const live = existing?._tag === 'Live' ? existing : [...started.sessions.values()].find((item) => item._tag === 'Live')
  if (live?._tag !== 'Live') throw new Error('Missing onboarding session')
  const assigned = yield* assignProposalReview(journal, proposal, live, started.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review', input: { facts: evidence('Holds', 'Staffing') } }, {
    _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn,
  })
  const accepted = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
  if (!existing) yield* observeSession(journal, accepted.state, live.key, 'Ended')
  return yield* readOpenProject(journal)
})
