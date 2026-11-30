// The page's derived model over the domain: every value here is computed from the project the
// journal folded, the engine's own derivations and the line tables. There is no page record type
// that holds state the domain could have; a need the domain does not spell out (every role once,
// a card's checked next action, estimate or no estimate) is a function over the same records, so
// the CLI and the page read one model.
import {
  acceptedContract, capacity, latestSession, parentOf, pendingFix, proposalLine, roleOf, rolesOf,
  staffOf, subscriptionOf, takeAsIsEligibility, taskRole, taskAdmission,
  type AcceptedContract, type Party, type Project, type Proposal, type Role, type Staff, type StaffSession,
  type Subscription, type Task,
} from '../../../core/schema/project.ts'
import { acceptedDirections, questionsFor } from '../../../core/derived/project/next-step.ts'
import { staffingPlanOf } from '../../../core/derived/project/staffing.ts'
import { taskChildren } from '../../../core/derived/project/task-tree.ts'
import { hostReviewQueue, hostTaskGroups, reviewCohort } from '../../../core/state/host-review.ts'
import { ownerProposals } from '../../../core/derived/project/review.ts'
import { ownerWaits, waitReason, type OwnerWait, type StepKind, type WaitReason } from '../../../core/derived/project/waits.ts'

export { hostReviewQueue, hostTaskGroups, reviewCohort, ownerProposals, ownerWaits, waitReason }
export type { OwnerWait, StepKind, WaitReason }

// Staffing: every role the project has, once, with the staff that serves it, its current session,
// its capacity and its subscription's estimate. A role no staff serves stays in the list.
export type StaffingRow = Readonly<{
  readonly role: Role
  readonly staff: Staff | undefined
  readonly session: StaffSession | undefined
  readonly capacity: ReturnType<typeof capacity>
  readonly estimate: Subscription['estimate'] | undefined
}>

export const staffingRows = (project: Project): readonly StaffingRow[] => rolesOf(project).map((role) => {
  const staff = staffOf(project, role.key)
  return {
    role, staff,
    session: staff === undefined ? undefined : latestSession(project, staff),
    capacity: staff === undefined ? null : capacity(project, staff),
    estimate: staff === undefined ? undefined : subscriptionOf(project, staff)?.estimate,
  }
})

// A number is an estimate or "No estimate": the domain holds the sum and its reason, the page
// never invents one.
export const estimateWords = (estimate: Subscription['estimate'] | undefined): string =>
  estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the window · ${estimate.why}`
    : 'No estimate'

export const capacityWords = (row: Pick<StaffingRow, 'capacity'>): readonly string[] =>
  row.capacity === null ? [] : [
    `${row.capacity.liveSessions} live · ${row.capacity.sessionLimit._tag === 'Limited'
      ? row.capacity.sessionLimit.max + ' sessions' : 'unlimited sessions'}`,
    `${row.capacity.usedSubagents}/${row.capacity.usedSubagents + row.capacity.freeSubagents} subagents in use`,
  ]

export const subscriptionsOf = (project: Project): readonly Subscription[] => {
  const seen = new Map<string, Subscription>()
  for (const staff of rolesOf(project).flatMap((role) => {
    const served = staffOf(project, role.key)
    return served === undefined ? [] : [served]
  })) {
    const subscription = subscriptionOf(project, staff)
    if (subscription) seen.set(subscription.key, subscription)
  }
  return [...seen.values()]
}

// The plan's own subscriptions, for a page that shows the arrangement before any role is served.
export const planOf = (project: Project) => staffingPlanOf(project)

// The accepted directions, newest first, as the sidebar's cards.
export const directionCards = (project: Project) => acceptedDirections(project)

// A proposal's checked next actions come from its own line: a move is offered only where the
// table carries a submission for it, so a card cannot offer something the engine refuses.
export type ProposalAction = Readonly<{ readonly move: string; readonly party: Party }>

const actionsFrom = (
  table: { readonly owes: Party; readonly moves: Readonly<Record<string, unknown>> },
): readonly ProposalAction[] => Object.entries(table.moves).flatMap(([move, raw]) => {
  const entry = raw as { readonly submission?: unknown; readonly owes?: Party }
  return entry.submission === undefined ? [] : [{ move, party: entry.owes ?? table.owes }]
})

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
export const raisedFacts = (project: Project, task: Task) => {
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
export const rowRoleWords = (project: Project, row: StaffingRow): readonly string[] =>
  (row.staff?.roles ?? []).map((key) => roleOf(project, key)?.name ?? key)

export const taskWaitWords = (
  project: Project, task: Task,
): readonly string[] => {
  if (taskAdmission(project, task) !== 'Allowed') return [`admission · ${taskAdmission(project, task)}`]
  const reason = waitReason(project, task)
  switch (reason._tag) {
    case 'Ready': return []
    case 'Replaced': return ['replaced by a partition']
    case 'Predecessor': return ['waits for its predecessor']
    case 'Contract': return ['waits for its parent’s contract']
    case 'Capacity': return ['waits for a subagent slot']
    case 'Paused': return ['its staff is paused']
    case 'Unsettled': return [`attempt ${reason.attempt} is unsettled`]
    case 'ReviewQueue': return [`queued for review at ${reason.position}`]
  }
}

export const roleWords = (project: Project, key: Task['role']): string => roleOf(project, key)?.name ?? key

export const taskRoleName = (project: Project, task: Task): string => roleWords(project, taskRole(task))
