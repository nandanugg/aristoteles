// Why a task or a staff row waits: the admission, host queue, capacity, session and attempt
// facts the engine itself checks, in the engine's own order. Nothing here is stored.
import { Schema } from 'effect'
import {
  AttemptNumber, TaskKey, latestSession, observationWaits, staffOf, subagentCapacity, taskAdmission, taskReviewStaff, taskRole,
  unsettledAttempt, type Of, type Project, type Staff, type Task,
} from '../../schema/project.ts'
import { hostReviewQueue } from '../../state/host-review.ts'

// The first condition the engine would meet. A task that is Ready has no condition holding
// it: its next step is due to its own actor.
export const WaitReason = Schema.Union([
  Schema.TaggedStruct('Ready', {}),
  Schema.TaggedStruct('Replaced', {}),
  Schema.TaggedStruct('Predecessor', { task: Schema.NullOr(TaskKey) }),
  Schema.TaggedStruct('Contract', {}),
  // The queue condition names what holds the task, not the queue entry's event number; the
  // staff screen's queue list is where a rank is shown.
  Schema.TaggedStruct('ReviewQueue', {}),
  Schema.TaggedStruct('Capacity', {}),
  Schema.TaggedStruct('Paused', {}),
  Schema.TaggedStruct('Unsettled', { attempt: AttemptNumber }),
])
export type WaitReason = Of<typeof WaitReason>

// A staff row's own wait: its session must be live before its staff can work, and a paused
// session holds its work. Capacity is the last condition because a full staff can still show
// its paused or missing session.
export type StaffWaitReason =
  | { readonly _tag: 'Ready' }
  | { readonly _tag: 'NoSession' }
  | { readonly _tag: 'Paused' }
  | { readonly _tag: 'Capacity' }

// The staff whose session takes the task's next move. A hosted review runs in the host's
// session; every other task runs in its role's staff. A ReadyToReview task's next move is the
// owner recording the command outcomes, so no staff session holds it.
const nextStaff = (project: Project, task: Task): Staff | undefined => {
  switch (task.phase._tag) {
    case 'Sent':
    case 'Working': return staffOf(project, taskRole(task))
    case 'Reviewing': return taskReviewStaff(project, task)
    default: return undefined
  }
}

// The host's review queue is one FIFO of task groups and proposals. A waiting hosted task is
// dispatchable only at the head; every other waiting member of a hosted group keeps its own
// entry while its group (or an earlier entry) runs. A task reviewed by its own staff does not
// use the host queue. The reason names the condition; the queue's own list shows the rank.
const waitingInHostQueue = (project: Project, task: Task): boolean => {
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Waiting') return false
  if (staffOf(project, task.reviewer)?.subagents !== 0) return false
  const head = hostReviewQueue(project)[0]
  return !(head?._tag === 'Task' && head.task.key === task.key)
}

// Only a start from Sent and a waiting review consume a subagent slot. A Working attempt
// already holds its slot and an Assigned review already holds its child.
const awaitingSubagent = (task: Task): boolean =>
  task.phase._tag === 'Sent' ||
  (task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting')

export const waitReason = (project: Project, task: Task): WaitReason => {
  const admission = taskAdmission(project, task)
  if (admission === 'Replaced') return { _tag: 'Replaced' }
  if (admission === 'Predecessor') return { _tag: 'Predecessor', task: null }
  if (admission === 'Contract') return { _tag: 'Contract' }
  // A Finished serial part also waits on a predecessor whose started attempt was never
  // observed: its admission is Allowed, but the engine refuses the start until it is reported.
  const [predecessor] = observationWaits(project, task)
  if (predecessor !== undefined) return { _tag: 'Predecessor', task: predecessor }

  const queue = waitingInHostQueue(project, task)
  if (queue) return { _tag: 'ReviewQueue' }

  // The engine's own order: a paused session cannot take the move at all, because the move
  // needs a live session; the subagent slot is checked after that.
  const staff = nextStaff(project, task)
  const session = staff && latestSession(project, staff)
  if (session?._tag === 'Paused') return { _tag: 'Paused' }

  if (staff && awaitingSubagent(task) && subagentCapacity(project, staff).freeSubagents === 0)
    return { _tag: 'Capacity' }

  const attempt = unsettledAttempt(task)
  if (attempt !== undefined) return { _tag: 'Unsettled', attempt }
  return { _tag: 'Ready' }
}

export const staffWaitReason = (project: Project, staff: Staff): StaffWaitReason => {
  const session = latestSession(project, staff)
  if (!session || session._tag === 'Ended') return { _tag: 'NoSession' }
  if (session._tag === 'Paused') return { _tag: 'Paused' }
  if (subagentCapacity(project, staff).freeSubagents === 0) return { _tag: 'Capacity' }
  return { _tag: 'Ready' }
}
