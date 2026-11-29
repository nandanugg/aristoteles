import { Result } from 'effect'
import { hostRole, activeWork, liveSession, taskReviewStaff, EventNumber, Rationale, refuse, type Task, latestSession, staffOf, subagentCapacity, type LiveSession, type Of, type Project, type Proposal, type Refusal, type StoredEvent } from '../../schema/project.ts'
import { hostQueuePositions, nextHostEntry } from '../../state/host-review.ts'

export { hostTaskQueue, nextHostReview } from '../../state/host-review.ts'

export const nextProposalReview = (
  project: Project, events: readonly StoredEvent[],
): Readonly<{ proposal: Proposal; session: LiveSession }> | null => {
  const host = staffOf(project, hostRole(project).key)
  if (!host || !subagentCapacity(project, host).freeSubagents) return null
  const session = latestSession(project, host)
  if (session?._tag !== 'Live') return null
  const entry = nextHostEntry(project, hostQueuePositions(events))
  return entry?._tag === 'Proposal' ? { proposal: entry.proposal, session } : null
}

// The proposal's waiting entry is also the review token, preserved across a release.
export const proposalReviewEntry = (proposal: Proposal): Of<typeof EventNumber> | undefined =>
  proposal.phase._tag === 'Reviewing' && proposal.phase.assignment._tag === 'Waiting'
    ? proposal.phase.assignment.queuedIn : undefined

export const ownerProposals = (project: Project): readonly Proposal[] =>
  [...project.proposals.values()].filter(({ phase }) =>
    phase._tag === 'WaitingForOwner')

const waiting = (task: Task) => task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'

export const mayAssignTaskReview = (
  project: Project, events: readonly StoredEvent[], task: Task, session: LiveSession,
): Result.Result<true, Refusal> => {
  if (!activeWork(project) || !waiting(task))
    return Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the current task phase.')))
  const current = liveSession(project, session.key)
  if (current?.staff.key !== session.staff.key)
    return Result.fail(refuse('RetiredSession', Rationale.make('Use the current live task session.')))
  const staff = taskReviewStaff(project, task)
  if (!staff || staff.key !== current.staff.key)
    return Result.fail(refuse('WrongActor', Rationale.make('The actor does not serve the assigned task role.')))
  if (!subagentCapacity(project, staff).freeSubagents)
    return Result.fail(refuse('NoCapacity', Rationale.make('The staff has no free subagent slot.')))
  if (staffOf(project, task.reviewer)?.subagents === 0) {
    const head = nextHostEntry(project, hostQueuePositions(events))
    if (head?._tag !== 'Task' || head.task.key !== task.key)
      return Result.fail(refuse('WrongMove', Rationale.make('Wait for the earlier ready review in the host queue.')))
  }
  return Result.succeed(true)
}
