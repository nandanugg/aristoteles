// The page's derived model over the domain: every value here is computed from the project the
// journal folded, the engine's own derivations and the line tables. There is no page record type
// that holds state the domain could have; a need the domain does not spell out (every role once,
// a card's checked next action, estimate or no estimate) is a function over the same records, so
// the CLI and the page read one model.
import {
  Markdown, ProposalSubmission, acceptedContract, capacity, latestSession, parentOf, pendingFix, proposalLine,
  roleOf, rolesOf, staffOf, subscriptionOf, takeAsIsEligibility, taskRole, taskAdmission,
  type AcceptedContract, type Assessment, type Of, type Party, type Project, type Proposal, type Role,
  type Staff, type StaffSession, type Subscription, type Task, type TaskPhase,
} from '../../../core/schema/project.ts'
import { acceptedDirections, questionsFor } from '../../../core/derived/project/next-step.ts'
import { staffingPlanOf } from '../../../core/derived/project/staffing.ts'
import { estimateWords, usageEstimate } from '../../../core/derived/project/usage.ts'
export { estimateWords }
import { taskChildren } from '../../../core/derived/project/task-tree.ts'
import { hostReviewQueue, hostTaskGroups, reviewCohort } from '../../../core/state/host-review.ts'
import { ownerProposals } from '../../../core/derived/project/review.ts'
import { ownerWaits, type OwnerWait, type StepKind } from '../../../core/derived/project/owner-waits.ts'
import { waitReason } from '../../../core/derived/project/waits.ts'

export { hostReviewQueue, hostTaskGroups, reviewCohort, ownerProposals, ownerWaits }
export type { OwnerWait, StepKind }

// Staffing: every role the project has, once, with the staff that serves it, its current session,
// its capacity and its subscription's estimate. A role no staff serves stays in the list. The
// row is a tagged sum, so a staffed row cannot carry a missing staff or estimate: the presence
// of a session is its own tagged state, not an optional field that can disagree.
export type StaffSessionRow =
  | { readonly _tag: 'NoSession' }
  | { readonly _tag: 'Session'; readonly session: StaffSession }

export type StaffingRow =
  | { readonly _tag: 'Unstaffed'; readonly role: Role }
  | {
    readonly _tag: 'Staffed'
    readonly role: Role
    readonly staff: Staff
    readonly session: StaffSessionRow
    readonly capacity: NonNullable<ReturnType<typeof capacity>>
    readonly estimate: Subscription['estimate']
  }

export const staffingRows = (project: Project): readonly StaffingRow[] => rolesOf(project).map((role): StaffingRow => {
  const staff = staffOf(project, role.key)
  if (!staff) return { _tag: 'Unstaffed', role }
  const subscription = subscriptionOf(project, staff)
  const served = capacity(project, staff)
  // The domain's staffing plan guarantees a subscription for every staff; a broken plan is
  // shown as an unstaffed role rather than an impossible capacity/estimate.
  if (!subscription || !served) return { _tag: 'Unstaffed', role }
  const latest = latestSession(project, staff)
  return {
    _tag: 'Staffed', role, staff, capacity: served, estimate: usageEstimate(project, subscription),
    session: latest ? { _tag: 'Session', session: latest } : { _tag: 'NoSession' },
  }
})

export const capacityWords = (value: NonNullable<ReturnType<typeof capacity>>): readonly Of<typeof Markdown>[] => [
  Markdown.make(`${value.liveSessions} live · ${value.sessionLimit._tag === 'Limited'
    ? value.sessionLimit.max + ' sessions' : 'unlimited sessions'}`),
  Markdown.make(`${value.usedSubagents}/${value.usedSubagents + value.freeSubagents} subagents in use`),
]

// A session's state as the old status colours, and the one predicate that says whether it
// still holds a pane. The staff screen, the role directory and the terminal view share them.
export const sessionStatusClass = (session: StaffSession): string =>
  session._tag === 'Live' ? 'run'
    : session._tag === 'Paused' ? 'waits'
      : session._tag === 'Starting' ? 'starting' : 'closed'

export const hasPane = (session: StaffSession): session is Extract<StaffSession, { _tag: 'Live' | 'Paused' }> =>
  session._tag === 'Live' || session._tag === 'Paused'

export const paneAddress = (session: StaffSession): string | undefined =>
  hasPane(session) ? session.pane.address : undefined

export const subscriptionsOf = (project: Project): readonly Subscription[] => {
  const seen = new Map<string, Subscription>()
  for (const staff of rolesOf(project).flatMap((role) => {
    const served = staffOf(project, role.key)
    return served === undefined ? [] : [served]
  })) {
    const subscription = subscriptionOf(project, staff)
    if (subscription) seen.set(subscription.key, subscription)
  }
  return [...seen.values()].map((subscription) => ({
    ...subscription, estimate: usageEstimate(project, subscription),
  }))
}

// The plan's own subscriptions, for a page that shows the arrangement before any role is served.
export const planOf = (project: Project) => staffingPlanOf(project)

// The accepted directions, newest first, as the sidebar's cards.
export const directionCards = (project: Project) => acceptedDirections(project)

// A proposal's checked next actions come from its own line: a move is offered only where the
// table carries a submission for it, so a card cannot offer something the engine refuses.
export type ProposalAction = Readonly<{
  readonly move: Of<typeof ProposalSubmission>['move']
  readonly party: Party
}>

const actionsFrom = (
  table: (typeof proposalLine)[keyof typeof proposalLine],
): readonly ProposalAction[] => Object.entries(table.moves).flatMap(([move, entry]) =>
  'submission' in entry && entry.submission !== undefined
    // The line table keys are the proposal's own submission moves; Object.entries drops
    // their literal type, so the key is taken back at the submission's move type.
    ? [{
      move: move as Of<typeof ProposalSubmission>['move'],
      party: 'owes' in entry && entry.owes !== undefined ? entry.owes : table.owes,
    }]
    : [])

export const proposalActions = (proposal: Proposal): readonly ProposalAction[] =>
  actionsFrom(proposalLine[proposal.phase._tag])

export const ownerProposalCards = (project: Project): readonly Readonly<{
  readonly proposal: Proposal
  readonly actions: readonly ProposalAction[]
}>[] => ownerProposals(project).map((proposal) => ({ proposal, actions: proposalActions(proposal) }))

// The task tree: the tasks no other task owns, each with the parts it owns.
export type TaskNode = Readonly<{ readonly task: Task; readonly children: readonly TaskNode[] }>

export const taskForest = (project: Project): readonly TaskNode[] => {
  const node = (task: Task): TaskNode => ({ task, children: taskChildren(project, task).map(node) })
  return [...project.tasks.values()].filter((task) => parentOf(project, task.key) === undefined).map(node)
}

// A raised task's fix facts are the domain's: its retained result, its assessment and the fix
// proposal still open for it.
export const raisedFacts = (project: Project, task: Task): {
  readonly raised: Extract<TaskPhase, { _tag: 'Raised' }>
  readonly retained: Extract<Extract<TaskPhase, { _tag: 'Raised' }>['retained'], { _tag: 'Retained' }> | undefined
  readonly assessment: Assessment | undefined
  readonly fix: Proposal | undefined
  readonly takeAsIs: ReturnType<typeof takeAsIsEligibility>
} | undefined => {
  if (task.phase._tag !== 'Raised') return undefined
  const phase = task.phase
  return {
    raised: phase,
    retained: phase.retained._tag === 'Retained' ? phase.retained : undefined,
    assessment: phase.fix._tag === 'Assessed' ? phase.fix.assessment : undefined,
    fix: pendingFix(project, task.key),
    takeAsIs: takeAsIsEligibility(phase),
  }
}

// The questions that address the owner, on their owners.
export const ownerQuestions = (project: Project) => questionsFor(project, project.owner)

// Contracts as free text: every parent whose contract binds, its promises and its version.
export type ContractLine = Readonly<{ readonly parent: Task; readonly contract: AcceptedContract }>

export const contractLines = (project: Project): readonly ContractLine[] =>
  [...project.tasks.values()].flatMap((parent) => {
    const contract = acceptedContract(project, parent.key)
    return contract === undefined ? [] : [{ parent, contract }]
  })

// A staff row's words: the role names it serves and the admission that holds its task.
export const rowRoleWords = (project: Project, row: StaffingRow): readonly Of<typeof Markdown>[] =>
  row._tag === 'Unstaffed' ? [] : row.staff.roles.map((key) => Markdown.make(roleOf(project, key)?.name ?? key))

export const taskWaitWords = (
  project: Project, task: Task,
): readonly Of<typeof Markdown>[] => {
  if (taskAdmission(project, task) !== 'Allowed') {
    return [Markdown.make(`admission · ${taskAdmission(project, task)}`)]
  }
  const reason = waitReason(project, task)
  switch (reason._tag) {
    case 'Ready': return []
    case 'Replaced': return [Markdown.make('replaced by a partition')]
    case 'Predecessor': return [Markdown.make('waits for its predecessor')]
    case 'Contract': return [Markdown.make('waits for its parent’s contract')]
    case 'Capacity': return [Markdown.make('waits for a subagent slot')]
    case 'Paused': return [Markdown.make('its staff is paused')]
    case 'Unsettled': return [Markdown.make(`attempt ${reason.attempt} is unsettled`)]
    case 'ReviewQueue': return [Markdown.make(`queued for review at ${reason.position}`)]
  }
}

export const roleWords = (project: Project, key: Task['role']): string => roleOf(project, key)?.name ?? key

export const taskRoleName = (project: Project, task: Task): string => roleWords(project, taskRole(task))
