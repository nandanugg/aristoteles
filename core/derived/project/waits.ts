// Why a task waits: the admission, capacity, session and queue facts that hold it, in the
// engine's own order. Nothing here is stored.
import {
  latestSession, staffOf, subagentCapacity, taskAdmission, taskReviewStaff, taskRole,
  unsettledAttempt, type AttemptNumber, type EventNumber, type Of, type Project, type Task,
} from '../../schema/project.ts'
import { hostReviewQueue } from '../../state/host-review.ts'

export type WaitReason =
  | { readonly _tag: 'Ready' }
  | { readonly _tag: 'Replaced' }
  | { readonly _tag: 'Predecessor' }
  | { readonly _tag: 'Contract' }
  | { readonly _tag: 'Capacity' }
  | { readonly _tag: 'Paused' }
  | { readonly _tag: 'Unsettled'; readonly attempt: Of<typeof AttemptNumber> }
  | { readonly _tag: 'ReviewQueue'; readonly position: Of<typeof EventNumber> }

const queuePosition = (project: Project, task: Task): Of<typeof EventNumber> | undefined => {
  if (task.phase._tag !== 'Reviewing' || task.phase.assignment._tag !== 'Waiting') return undefined
  const entry = hostReviewQueue(project).find((queued) => queued._tag === 'Task' && queued.task.key === task.key)
  return entry?._tag === 'Task' ? task.phase.assignment.queuedIn : undefined
}

export const waitReason = (project: Project, task: Task): WaitReason => {
  const admission = taskAdmission(project, task)
  if (admission === 'Replaced') return { _tag: 'Replaced' }
  if (admission === 'Predecessor') return { _tag: 'Predecessor' }
  if (admission === 'Contract') return { _tag: 'Contract' }
  const position = queuePosition(project, task)
  if (position !== undefined) return { _tag: 'ReviewQueue', position }
  const staff = task.phase._tag === 'Reviewing' ? taskReviewStaff(project, task) : staffOf(project, taskRole(task))
  if (staff && task.phase._tag !== 'Working' && subagentCapacity(project, staff).freeSubagents === 0)
    return { _tag: 'Capacity' }
  const session = staff && latestSession(project, staff)
  if (session?._tag === 'Paused') return { _tag: 'Paused' }
  const attempt = unsettledAttempt(task)
  if (attempt !== undefined) return { _tag: 'Unsettled', attempt }
  return { _tag: 'Ready' }
}
