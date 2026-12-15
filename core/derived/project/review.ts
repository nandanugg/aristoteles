import { Result } from 'effect'
import { hostRole, activeWork, liveSession, staffOf, taskReviewer, taskReviewStaff, EventNumber, proposalLine, Rationale, refuse, type Party, type ProposalSubmission, type Task, latestSession, subagentCapacity, type LiveSession, type Of, type Project, type Proposal, type Refusal, type Staff } from '../../schema/project.ts'
import { nextHostEntry } from '../../state/host-review.ts'

export { hostTaskQueue, nextHostReview } from '../../state/host-review.ts'

const subagentRoom = (project: Project, staff: Staff): boolean => {
  const limit = staff.subagents._tag === 'Present' ? Number(staff.subagents.count) : 0
  return Number(subagentCapacity(project, staff).usedSubagents) < limit
}

export const nextProposalReview = (
  project: Project,
): Readonly<{ proposal: Proposal; session: LiveSession }> | null => {
  const host = staffOf(project, hostRole(project).key)
  if (!host || !subagentRoom(project, host)) return null
  const session = latestSession(project, host)
  if (session?._tag !== 'Live') return null
  const entry = nextHostEntry(project)
  return entry?._tag === 'Proposal' ? { proposal: entry.proposal, session } : null
}

// The proposal's waiting entry is also the review token, preserved across a release.
export const proposalReviewEntry = (proposal: Proposal): Of<typeof EventNumber> | undefined =>
  proposal.phase._tag === 'Reviewing' && proposal.phase.assignment._tag === 'Waiting'
    ? proposal.phase.assignment.queuedIn : undefined

export const ownerProposals = (project: Project): readonly Proposal[] =>
  [...project.proposals.values()].filter(({ phase }) =>
    phase._tag === 'WaitingForOwner')

// A proposal's checked next actions come from its own line: a move is offered only where the
// table carries a submission for it, so a card and a modal cannot offer something the engine
// refuses. One derivation serves the proposal card, the direction modal and the page.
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
      // Proposal moves name one party; a keyed duty (a Working stop) is not one.
      party: 'owes' in entry && typeof entry.owes === 'string' ? entry.owes : table.owes,
    }]
    : [])

export const proposalActions = (project: Project, proposal: Proposal): readonly ProposalAction[] => {
  const actions = actionsFrom(proposalLine[proposal.phase._tag])
  if (proposal.phase._tag !== 'Drafting') return actions
  const settings = proposal.subject.value._tag === 'Settings'
  const active = project.phase._tag === 'Active' || project.phase._tag === 'Started'
  // A Settings draft accepts only after activation and submits only during onboarding; every
  // other draft submits for review. Offer only what the fold admits, so no view shows a refused
  // control.
  return actions.filter(({ move }) =>
    move === 'accept' ? settings && active
      : move === 'submit' ? !settings || project.phase._tag === 'Onboarding'
        : true)
}

// The owner's moves a waiting proposal offers. While the host's accept ask for this proposal
// is open, that relay is the one accept control: the card and the direction modal hide their
// own accept and remove so the same decision is not offered twice. A declined ask brings both
// back.
export const proposalMoves = (project: Project, proposal: Proposal): readonly ProposalAction[] => {
  const actions = proposalActions(project, proposal)
  // Onboarding has one acceptance: Accept and activate accepts every waiting draft and
  // activates in one transaction, so no per-proposal accept control is offered. Revisions go
  // through the host, so no onboarding draft offers a send back control on the page.
  if (project.phase._tag === 'Onboarding' && proposal.subject._tag === 'Onboarding')
    return actions.filter(({ move }) => move !== 'accept' && move !== 'sendBack')
  const asked = proposal.phase._tag === 'WaitingForOwner' && [...project.acts.values()].some((act) =>
    act.phase._tag === 'Asked' && act.move._tag === 'Accept' && act.move.proposal === proposal.key)
  return asked ? actions.filter(({ move }) => move !== 'accept' && move !== 'remove') : actions
}

const waiting = (task: Task) => task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'

export const mayAssignTaskReview = (
  project: Project, task: Task, session: LiveSession,
): Result.Result<true, Refusal> => {
  if (!activeWork(project) || !waiting(task))
    return Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the current task phase.')))
  const current = liveSession(project, session.key)
  if (current?.staff !== session.staff)
    return Result.fail(refuse('RetiredSession', Rationale.make('Use the current live task session.')))
  const staff = taskReviewStaff(project, task)
  if (!staff || staff.key !== current.staff)
    return Result.fail(refuse('WrongActor', Rationale.make('The actor does not serve the assigned task role.')))
  if (!subagentRoom(project, staff))
    return Result.fail(refuse('NoCapacity', Rationale.make('The staff has no free subagent slot.')))
  if (staffOf(project, taskReviewer(task))?.subagents._tag === 'None') {
    const head = nextHostEntry(project)
    if (head?._tag !== 'Task' || head.task.key !== task.key)
      return Result.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
  }
  return Result.succeed(true)
}
