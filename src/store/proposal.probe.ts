import { Effect, Schema } from 'effect'
import { projectOnboard } from '../../adapters/cli/commands/project.ts'
import { Authority, withStaffProbe, type AuthenticatedActor } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import { staffedIn, ApprovedFiles, hostRole, rolesOf,
  Direction, Name, ProposalKey, ReviewFindings, Risk, RoleKey, Rationale,
  changeSizeReviewRule, proposalReviewDirection, proposalReviewRules, settings,
  type ProposalValue, type Refusal, type RoleChange, StaffSessionKey, type Of, type Project, StaffingPlan,
} from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import { ownerInput, pretrialInput, staffProbe, startSession, host, pipeline, session, staff } from './project.probe.ts'
import { ownerAuthority } from './question.probe.ts'

export const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document',
  summary: { lead: 'Show the evidence for every result.', points: ['Each result names what it changed and the check that passed.'] },
  brief: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  stages: [
    { name: 'Write', role: host.key, brief: 'Write the document.', where: { _tag: 'Project' } },
    { name: 'Review', role: pipeline.key, brief: 'Review the document.', where: { _tag: 'Project' } },
  ],
  relations: [
    {
      name: 'Write completion', from: 'Write', to: 'Review', kind: 'Completion',
      summary: { lead: 'Review the written document.', points: ['Check the result against the direction.'] },
      handsOver: 'Hand the document to review.', expectsBack: 'Say whether the document holds the direction.',
    },
    {
      name: 'Review completion', from: 'Review', to: 'Write', kind: 'Completion',
      summary: { lead: 'Return the review to writing.', points: ['Write the next revision from the review.'] },
      handsOver: 'Hand the review back to writing.', expectsBack: 'Report the revised document.',
    },
  ],
  standards: [{
    _tag: 'Standard', name: 'Evidence', summary: { lead: 'Report what the checks show.', points: ['Cite the observation behind each claim.'] },
    brief: 'Report what the tests show.', scope: { _tag: 'Everywhere' },
    rules: [{
      _tag: 'Rule', name: 'Tests pass', brief: 'Run the tests.',
      verification: { _tag: 'Command', text: 'bun test' },
      knownBreaks: [], examples: { holds: [{ _tag: 'MadeUp', text: 'All tests pass.' }], breaks: [{ _tag: 'MadeUp', text: 'One test fails.' }] },
    }],
  }],
})
// A test direction names stages and adds one review stage per reviewer role, with a
// Completion relation from every work stage to its reviewer for the fixture's stageNameFor.
// Production Direction checks unique stage names, known endpoints and no self relation;
// relations impose no completion count and a task's reviewer is the sender's stored choice.
export type StageSpec = {
  readonly name: string
  readonly role: Of<typeof RoleKey>
  readonly reviewer?: Of<typeof RoleKey>
  readonly brief?: string
}
export const relation = (
  from: string, to: string, kind: 'Delegation' | 'Completion',
) => ({
  name: `${from} ${kind} ${to}`, from, to, kind,
  summary: { lead: 'Hand work along.', points: ['The relation names what crosses the gap.'] },
  handsOver: 'Hand the result over.', expectsBack: 'Say whether the result holds.',
})
export const stagesAndRelations = (base: Of<typeof Direction>, specs: readonly StageSpec[]) => {
  const stages = specs.map(({ name, role, brief }) => ({
    ...base.stages[0]!, name, role, ...(brief === undefined ? {} : { brief }),
  }))
  const relations: ReturnType<typeof relation>[] = []
  const reviews = new Map<string, string>()
  const added: string[] = []
  for (const spec of specs) {
    const reviewer = spec.reviewer ?? pipeline.key
    let to = reviews.get(reviewer)
    if (to === undefined) {
      const baseName = base.stages.find(({ role }) => role === reviewer)?.name
      const preferred = baseName ?? 'Review ' + String(reviewer).replace(/^role:/u, '')
      to = preferred
      while (stages.some(({ name }) => name === to) || to === spec.name) to = to + ' stage'
      stages.push({
        ...base.stages[0]!, name: to, role: reviewer,
        brief: reviewer === pipeline.key ? 'Review the document.' : 'Review the result.',
      })
      reviews.set(reviewer, to)
      added.push(to)
    }
    relations.push(relation(spec.name, to, 'Completion'))
  }
  for (const name of added) {
    const target = stages.find((stage) => stage.name !== name)
    if (target) relations.push(relation(name, target.name, 'Completion'))
  }
  return { stages, relations }
}
export const stageNameFor = (
  value: Of<typeof Direction>, role: Of<typeof RoleKey>, reviewer: Of<typeof RoleKey> = pipeline.key,
): Of<typeof Name> => {
  const stage = value.stages.find((candidate) => candidate.role === role &&
    value.relations.some(({ kind, from, to }) => kind === 'Completion' && from === candidate.name &&
      value.stages.some((target) => target.name === to && target.role === reviewer)))
  if (!stage) throw new Error(`No stage with role ${role} reviewed by ${reviewer} in direction ${value.name}`)
  return stage.name
}
export type EvidenceSubject =
  | ProposalValue
  | Exclude<ProposalValue['_tag'], 'Role'>
  | RoleChange['_tag']

const rulesAndTag = (
  target: EvidenceSubject,
): Readonly<{ rules: ReturnType<typeof proposalReviewRules>; tag: ProposalValue['_tag'] }> => {
  if (typeof target !== 'string')
    return { rules: proposalReviewRules(target), tag: target._tag }
  switch (target) {
    case 'Settings':
      return { rules: [], tag: 'Settings' }
    case 'Direction':
      return { rules: [...proposalReviewDirection.rules.Direction, changeSizeReviewRule], tag: 'Direction' }
    case 'Staffing':
      return { rules: [...proposalReviewDirection.rules.Staffing, changeSizeReviewRule], tag: 'Staffing' }
    case 'Contract':
      return { rules: [...proposalReviewDirection.rules.Contract, changeSizeReviewRule], tag: 'Contract' }
    case 'Added':
    case 'Edited':
      return { rules: [...proposalReviewDirection.rules.Role, changeSizeReviewRule], tag: 'Role' }
    case 'Removed':
      return { rules: [changeSizeReviewRule], tag: 'Role' }
    default: { const never: never = target; return never }
  }
}

export const evidence = (
  verdict: 'Holds' | 'Breaks', target: EvidenceSubject = 'Direction',
): ReviewFindings => {
  const { rules, tag } = rulesAndTag(target)
  return Schema.decodeUnknownSync(ReviewFindings)({
    outcomes: rules.map((criterion) => ({ _tag: verdict, criterion, evidence: {
      _tag: 'Quote', file: 'proposal.json', lines: { first: 2, last: 2 }, text: JSON.stringify(tag),
    } })), notes: [],
  })
}
export const minorRisk: Of<typeof Risk> = { _tag: 'Minor' }
export const majorRisk = (why = 'This changes the workflow.'): Of<typeof Risk> =>
  ({ _tag: 'Major', why: Rationale.make(why) })
export const cliProposal = (
  journal: Journal, project: Project, input: unknown, auth: AuthenticatedActor = ownerAuthority,
  review?: Parameters<typeof projectOnboard>[3],
) => projectOnboard(journal, project.read, Bun.YAML.stringify(pretrialInput(input)), review).pipe(
  Effect.provideService(Authority, { actor: Effect.succeed(auth) }),
  withStaffProbe(staffProbe),
)
export const proposeStaffing = (
  journal: Journal, project: Project, plan: StaffingPlan, key: Of<typeof ProposalKey>,
) => cliProposal(journal, project, { line: 'Proposal', key, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } } })

export const settingsValue = (retryLimit: number, hostWait = 10): Of<typeof settings> =>
  Schema.decodeUnknownSync(settings)({ _tag: 'Settings', retryLimit, hostWait })

// A fixture opens a Settings draft through the same checked path the page and CLI use; after
// activation the owner accepts that draft directly.
export const proposeSettings = (
  journal: Journal, project: Project, value: Of<typeof settings>, key = ProposalKey.make('proposal:settings-' + project.read),
): Effect.Effect<{ readonly state: Project; readonly key: Of<typeof ProposalKey> }, Refusal> => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  return { state: opened.state, key }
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
// drafts are accepted together by Accept and activate (`Project.Onboarding.next`); a later
// staffing change on a Started project still goes through its review and accept.
export const acceptStaffing = (journal: Journal, project: Project, plan: StaffingPlan) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:staffing-' + project.read)
  const proposed = yield* proposeStaffing(journal, project, plan, key)
  const line = { line: 'Proposal', key } as const
  const staged = yield* cliProposal(journal, proposed.state, { ...line, move: 'submit', input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } } })
  const proposal = staged.state.proposals.get(key)
  if (!proposal) throw new Error('Missing staffing proposal')
  if (proposal.phase._tag === 'WaitingForOwner' && staged.state.phase._tag === 'Onboarding') {
    const hasDirection = [...staged.state.proposals.values()].some((item) =>
      item.subject._tag === 'Onboarding' && item.subject.value._tag === 'Direction' && item.phase._tag !== 'Removed')
    let ready = staged.state
    if (!hasDirection) {
      const selected = Schema.decodeUnknownSync(Direction)({
        ...direction, standards: [],
        ...stagesAndRelations(direction, rolesOf(ready).map((entry) => ({
          name: String(entry.name), role: entry.key,
        }))),
      })
      const directionKey = ProposalKey.make('proposal:direction-' + ready.read)
      const drafted = yield* cliProposal(journal, ready, {
        line: 'Proposal', key: directionKey, move: 'open',
        input: { subject: { _tag: 'Onboarding' }, value: selected, previous: { _tag: 'None' } },
      })
      ready = (yield* cliProposal(journal, drafted.state, {
        line: 'Proposal', key: directionKey, move: 'submit', input: { value: selected },
      })).state
    }
    const files = Schema.decodeUnknownSync(ApprovedFiles)([{ path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' }])
    const activating = yield* ownerInput(journal, { read: ready.read, line: 'Project', move: 'next', input: { files } })
    const hostMember = [...plan.staff.values()].find((member) => member.roles.includes(hostRole(activating.state).key))
    if (!hostMember) throw new Error('Missing host staff in staffing plan')
    const bootstrapKey = StaffSessionKey.make('session:staffing-bootstrap-' + activating.state.read)
    const started = yield* startSession(journal, activating.state, {
      key: bootstrapKey, staff: hostMember.key, address: session.address, staffedIn: staffedIn(activating.state),
    })
    yield* observeSession(journal, started.state, bootstrapKey, 'Ended')
    return yield* readOpenProject(journal)
  }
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
  const reviewed = yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Staffing'), risk: majorRisk('The staffing plan changes.') },
  }, {
    _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn,
  })
  const reviewedPhase = reviewed.state.proposals.get(key)?.phase
  const acceptedState = reviewedPhase?._tag === 'Accepted' ? reviewed.state
    : (yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })).state
  if (!existing) yield* observeSession(journal, acceptedState, live.key, 'Ended')
  return yield* readOpenProject(journal)
})
