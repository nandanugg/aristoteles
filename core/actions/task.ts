import { Effect } from 'effect'
import { ModelName, Rationale, refuse, guidanceKey, labelArtifactProblem, liveSession, activeWork, boundHostSession, staffModelForRole, staffOfSession, taskRole, taskReviewer, taskReviewStaff, taskLine, type CommandOutcome, type Of, type Refusal, type Project, type StoredEvent, type Task, type TaskKey, type TaskDraft, type TaskDraftWithPartition, type ReadPosition } from '../schema/project.ts'
import type { Committed, Journal } from '../services/project.ts'
import type { History } from '../state/history.ts'
import { Authority, recordObserved, submit, type AuthenticatedActor } from './project.ts'
import { readOpenProject, readProjectWithHistory } from './staff-session.ts'

export const sendTask = (
  journal: Journal, key: Of<typeof TaskKey>, read: Of<typeof ReadPosition>, input: Of<typeof TaskDraft | typeof TaskDraftWithPartition>,
): Effect.Effect<Committed, Refusal, Authority> => Effect.gen(function* () {
  // A task may name only labels and artifacts its own pinned Direction declares. The Direction
  // is the one declaration; a new label or artifact is a guidance change, never an
  // unannounced task input.
  const value = (yield* readProjectWithHistory(journal)).history.guidance.get(guidanceKey(input.direction))
  const direction = value?._tag === 'Direction' ? value : undefined
  if (!direction)
    return yield* Effect.fail(refuse('Stale', Rationale.make('The task direction is not in the shared guidance store.')))
  const problem = labelArtifactProblem(direction, input)
  if (problem) return yield* Effect.fail(refuse('InvalidInput', problem))
  return yield* submit(journal, { read, line: 'Task', key, move: 'open',
    input: 'partition' in input ? { ...input, _tag: 'Partition' } : { ...input, _tag: 'Brief' },
  })
})

export const reportWork = (
  journal: Journal, key: Of<typeof TaskKey>, read: Of<typeof ReadPosition>, input: Of<typeof taskLine.Sent.moves.next.submission.input | typeof taskLine.Working.moves.next.submission.input | typeof taskLine.Working.moves.raise.submission.input>,
): Effect.Effect<Committed, Refusal, Authority> =>
  submit(journal, { read, line: 'Task', key, move: 'reason' in input ? 'raise' : 'next', input })

// The model that reads a task brief as a working or reviewing child. Owners and hosts that
// are only sending work have no child model, so their brief has no characteristics section.
export const taskViewerModel = (
  project: Project, task: Task, actor: AuthenticatedActor,
): Of<typeof ModelName> | undefined => {
  if (actor._tag === 'Human' || actor._tag === 'Host') return undefined
  if (actor._tag === 'Review') {
    const staff = taskReviewStaff(project, task)
    return staff ? staffModelForRole(staff, taskReviewer(task)) : undefined
  }
  const staff = staffOfSession(project, actor.session)
  if (!staff) return undefined
  if (staff.roles.includes(taskRole(task))) return staffModelForRole(staff, taskRole(task))
  if (staff.roles.includes(taskReviewer(task))) return staffModelForRole(staff, taskReviewer(task))
  return undefined
}

export const taskBrief = (journal: Journal, key: Of<typeof TaskKey>): Effect.Effect<{
  readonly project: Project; readonly task: Task; readonly history: History; readonly events: readonly StoredEvent[];
  readonly viewerModel: Of<typeof ModelName> | undefined
}, Refusal, Authority> =>
  Effect.gen(function* () {
    const actor = yield* (yield* Authority).actor
    const { project, history, events } = yield* readProjectWithHistory(journal)
    const task = project.tasks.get(key)
    if (!task || !activeWork(project))
      return yield* Effect.fail(refuse('WrongMove', Rationale.make('This task is unavailable.')))
    const viewerModel = taskViewerModel(project, task, actor)
    if (actor._tag === 'Human') return { project, task, history, events, viewerModel }
    if (actor._tag === 'Host' && project.phase._tag === 'Started' &&
      actor.session.key === boundHostSession(project)?.key) return { project, task, history, events, viewerModel }
    if (actor._tag === 'Staff' || actor._tag === 'Review') {
      const session = liveSession(project, actor.session.key)
      if (session?.staff !== actor.session.staff)
        return yield* Effect.fail(refuse('RetiredSession', Rationale.make('Read from the current task session.')))
      if (actor._tag === 'Review') {
        const phase = task.phase
        if (actor.line === 'Task' && actor.key === key &&
            ((phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
              phase.assignment.actor.key === session.key && phase.assignment.queuedIn === actor.queuedIn) ||
             (phase._tag === 'Requested' && phase.work._tag === 'Review' &&
              phase.work.assignment.actor.key === session.key && phase.work.assignment.queuedIn === actor.queuedIn)))
          return { project, task, history, events, viewerModel }
        return yield* Effect.fail(refuse('RetiredSession', Rationale.make('Read from the current fresh review.')))
      }
      const staff = staffOfSession(project, session)
      if (staff?.roles.some((role) => role === taskRole(task) || role === taskReviewer(task)))
        return { project, task, history, events, viewerModel }
    }
    return yield* Effect.fail(refuse('WrongActor', Rationale.make('Read the brief as the owner, host or assigned staff.')))
  })

export const recordTaskCommands = (
  journal: Journal, key: Of<typeof TaskKey>, read: Of<typeof ReadPosition>, outcomes: readonly CommandOutcome[],
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  return yield* recordObserved(journal, project.owner, read, { line: 'Task', key, from: 'ReadyToReview', move: 'next', input: { outcomes } })
})
