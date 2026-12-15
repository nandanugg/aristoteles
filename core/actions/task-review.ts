import { DateTime, Effect, Result, Schema } from 'effect'
import { mayAssignTaskReview } from '../derived/project/review.ts'
import { Rationale, EventNumber, ReadPosition, StoredEvent, refuse, staffedIn, type LiveSession, type Project, type Refusal, type TaskKey, type Of, type TaskReviewFindings } from '../schema/project.ts'
import { journalGuidance, type Committed, type Journal, type Write } from '../services/project.ts'
import { hostTaskGroups } from '../state/host-review.ts'
import { continueFolded, foldWithHistory, readPosition } from '../state/project.ts'
import { Authority, commitProjectMove, submit } from './project.ts'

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
// member in one append, all under the group token. The head must be the next review in the
// shared host FIFO; this check runs before a provider child is launched.
export const checkTaskReviewGroup = (
  project: Project, key: Of<typeof TaskKey>, session: LiveSession,
): Effect.Effect<Of<typeof EventNumber>, Refusal> => {
  const [group] = hostTaskGroups(project)
  if (!group || group.head.key !== key)
    return Effect.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
  const allowed = mayAssignTaskReview(project, group.head, session)
  return Result.isFailure(allowed) ? Effect.fail(allowed.failure) : Effect.succeed(group.position)
}

export const assignTaskReviewGroup = (
  journal: Journal, project: Project, keys: readonly Of<typeof TaskKey>[], session: LiveSession,
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const at = yield* DateTime.now
  const edit: Write = (events, number) => Result.flatMap(foldWithHistory(events, null, journalGuidance(journal).snapshot()), (journalFold) => {
    const { state } = journalFold
    if (!state) return Result.fail(refuse('WrongMove', Rationale.make('That task is unavailable.')))
    if (project.read > readPosition(state))
      return Result.fail(refuse('Stale', Rationale.make('That read is ahead of the journal.')))
    const head = state.tasks.get(keys[0]!)
    if (!head || keys.some((key) => state.tasks.get(key)?.changedIn !== undefined &&
        (state.tasks.get(key)!.changedIn > project.read)) ||
        staffedIn(project) !== staffedIn(state))
      return Result.fail(refuse('Stale', Rationale.make('The tasks or staffing changed before the review opened.')))
    const group = hostTaskGroups(state)[0]
    if (!group || group.head.key !== keys[0] || group.members.length !== keys.length ||
        keys.some((key) => !group.members.some(({ key: member }) => member === key)))
      return Result.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
    const allowed = mayAssignTaskReview(state, head, session)
    if (Result.isFailure(allowed)) return Result.fail(allowed.failure)
    const written: StoredEvent[] = keys.map((key, index) => ({
      line: 'Task' as const, key, from: 'Reviewing' as const, move: 'assign' as const,
      input: { staffedIn: staffedIn(state) },
      number: EventNumber.make(number + index), actor: { _tag: 'Session', key: session.key } as const,
      read: project.read, at,
    }))
    if (written.some((entry) => !Schema.is(StoredEvent)(entry)))
      return Result.fail(refuse('WrongMove', Rationale.make('The stored input must match the move on its line.')))
    const folded = continueFolded(written, journalFold)
    if (Result.isFailure(folded)) return Result.fail(folded.failure)
    const next = folded.success.state
    return next
      ? Result.succeed({ event: written[0]!, following: written.slice(1), state: next })
      : Result.fail(refuse('WrongMove', Rationale.make('Apply these moves to an open project.')))
  })
  return yield* journal.transact(edit)
})

export const reportTaskReview = (
  journal: Journal, key: Of<typeof TaskKey>, read: Of<typeof ReadPosition>, findings: TaskReviewFindings,
): Effect.Effect<Committed, Refusal, Authority> => submit(journal, { read, line: 'Task', key, move: 'review', input: { findings } })
