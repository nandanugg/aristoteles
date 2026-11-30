import { Effect, Result } from 'effect'
import { mayAssignTaskReview } from '../derived/project/review.ts'
import { Rationale, EventNumber, ReadPosition, refuse, staffedIn, type LiveSession, type Project, type Refusal, type TaskKey, type Of, type TaskReviewFacts } from '../schema/project.ts'
import type { Committed, Journal } from '../services/project.ts'
import { hostTaskGroups } from '../state/host-review.ts'
import { Authority, commitProjectMove, commitProjectMoves, submit } from './project.ts'

export const checkTaskReview = (
  project: Project, key: Of<typeof TaskKey>, session: LiveSession,
): Effect.Effect<Of<typeof EventNumber>, Refusal> => {
  const task = project.tasks.get(key)
  if (!task) return Effect.fail(refuse('WrongMove', Rationale.make('That task is unavailable.')))
  const allowed = mayAssignTaskReview(project, task, session)
  if (Result.isFailure(allowed)) return Effect.fail(allowed.failure)
  const phase = task.phase
  return phase._tag === 'Reviewing' && phase.assignment._tag === 'Waiting'
    ? Effect.succeed(phase.assignment.queuedIn)
    : Effect.fail(refuse('WrongMove', Rationale.make('That task is not waiting for a review.')))
}

export const assignTaskReview = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, session: LiveSession,
): Effect.Effect<Committed, Refusal> => commitProjectMove(journal, { _tag: 'Session', key: session.key }, project.read, (current) => {
  const task = current?.tasks.get(key)
  if (!current || !task) return Result.fail(refuse('WrongMove', Rationale.make('That task is unavailable.')))
  if (task.changedIn > project.read || staffedIn(project) !== staffedIn(current))
    return Result.fail(refuse('Stale', Rationale.make('The task or staffing changed before the review opened.')))
  const allowed = mayAssignTaskReview(current, task, session)
  if (Result.isFailure(allowed)) return Result.fail(allowed.failure)
  return Result.succeed({ line: 'Task', key, from: 'Reviewing', move: 'assign', input: { staffedIn: staffedIn(current) } })
})

// One fresh review serves a whole guidance group: the head's dispatch opens every waiting
// member in one append, all under the group token.
export const assignTaskReviewGroup = (
  journal: Journal, project: Project, keys: readonly Of<typeof TaskKey>[], session: LiveSession,
): Effect.Effect<Committed, Refusal> => commitProjectMoves(journal, { _tag: 'Session', key: session.key }, project.read, (current) => {
  if (!current) return Result.fail(refuse('WrongMove', Rationale.make('That task is unavailable.')))
  const head = current.tasks.get(keys[0]!)
  if (!head || keys.some((key) => current.tasks.get(key)?.changedIn !== undefined &&
      (current.tasks.get(key)!.changedIn > project.read)) ||
      staffedIn(project) !== staffedIn(current))
    return Result.fail(refuse('Stale', Rationale.make('The tasks or staffing changed before the review opened.')))
  const group = hostTaskGroups(current)[0]
  if (!group || group.head.key !== keys[0] || group.members.length !== keys.length ||
      keys.some((key) => !group.members.some(({ key: member }) => member === key)))
    return Result.fail(refuse('WrongMove', Rationale.make('Wait for the earlier ready review in the host queue.')))
  const allowed = mayAssignTaskReview(current, head, session)
  if (Result.isFailure(allowed)) return Result.fail(allowed.failure)
  return Result.succeed(keys.map((key) => ({
    line: 'Task' as const, key, from: 'Reviewing' as const, move: 'assign' as const,
    input: { staffedIn: staffedIn(current) },
  })))
})

export const reportTaskReview = (
  journal: Journal, key: Of<typeof TaskKey>, read: Of<typeof ReadPosition>, facts: TaskReviewFacts,
): Effect.Effect<Committed, Refusal, Authority> => submit(journal, { read, line: 'Task', key, move: 'review', input: { facts } })
