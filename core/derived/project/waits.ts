// Why a task or a staff row waits: the admission, host queue, capacity, session and attempt
// facts the engine itself checks, in the engine's own order. Nothing here is stored. Every
// journal-derived reason names the subject that owes the ending move (its key), so no such wait
// is silent (B30); a held command guard is an effects-layer transient and is refused, not waited
// on (see the S5 fix report, D8).
import { Schema } from 'effect'
import {
  AttemptNumber, ProposalKey, TaskKey, latestSession, observationWaits, parentOf, senderOf, staffOf, subagentCapacity,
  taskAdmission, taskLine, taskMembership, taskReviewStaff, taskRole, unsettledAttempt,
  type Of, type Party, type Project, type Staff, StaffKey, type Task,
} from '../../schema/project.ts'
import { hostReviewQueue, hostRunningGroupFor } from '../../state/host-review.ts'

// The queue entry a task waits behind: a task review (waiting, or running for its group) or a
// proposal review.
export const QueueAhead = Schema.Union([
  Schema.TaggedStruct('Task', { task: TaskKey }),
  Schema.TaggedStruct('Proposal', { proposal: ProposalKey }),
])
export type QueueAhead = Of<typeof QueueAhead>

// The first condition the engine would meet. A task that is Ready has no condition holding
// it: its next step is due to its own actor.
export const WaitReason = Schema.Union([
  Schema.TaggedStruct('Ready', {}),
  Schema.TaggedStruct('Replaced', {}),
  Schema.TaggedStruct('Predecessor', { task: TaskKey }),
  Schema.TaggedStruct('Contract', { parent: TaskKey }),
  // The queue condition names the entry ahead, so the page and `work wait` can say who holds
  // the place; the staff screen's queue list is where a rank is shown.
  Schema.TaggedStruct('ReviewQueue', { ahead: QueueAhead }),
  Schema.TaggedStruct('Capacity', { staff: StaffKey }),
  Schema.TaggedStruct('Paused', { staff: StaffKey }),
  Schema.TaggedStruct('Unsettled', { task: TaskKey, attempt: AttemptNumber }),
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

// The first part of a Serial order that still holds the task: it is Done, or Dropped when the
// order needs only the finished state. The task waits for that part, not for a rank.
const blockingPart = (project: Project, task: Task): Of<typeof TaskKey> | undefined => {
  const parent = parentOf(project, task.key)
  if (parent?.work._tag !== 'Parent') return undefined
  const part = parent.work.partition.parts.find(({ task: key }) => key === task.key)
  if (part?.order._tag !== 'Serial') return undefined
  const order = part.order
  return order.after.find((key) => {
    const prior = project.tasks.get(key)
    if (!prior) return true
    if (prior.phase._tag === 'Done') return false
    return !(order.needs === 'Finished' && prior.phase._tag === 'Dropped')
  })
}

// The host's review queue is one FIFO of task groups and proposals. A waiting hosted task is
// dispatchable only at the head; a waiting member of a running group has no FIFO entry (the
// whole group is excluded while a member is assigned), so that member waits behind its own
// group's assigned review instead. A task reviewed by its own staff does not use the host
// queue. The ahead entry is returned rather than indexing the FIFO, so this cannot assume a
// head the FIFO does not have.
const hostQueueAhead = (project: Project, task: Task): QueueAhead | undefined => {
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Waiting') return undefined
  if (staffOf(project, task.reviewer)?.subagents !== 0) return undefined
  const running = hostRunningGroupFor(project, task)
  if (running) return { _tag: 'Task', task: running.head.key }
  const head = hostReviewQueue(project)[0]
  if (head === undefined) return undefined
  if (head._tag === 'Task') return head.task.key === task.key ? undefined : { _tag: 'Task', task: head.task.key }
  return { _tag: 'Proposal', proposal: head.proposal.key }
}

// Only a start from Sent and a waiting review consume a subagent slot. A Working attempt
// already holds its slot and an Assigned review already holds its child.
const awaitingSubagent = (task: Task): boolean =>
  task.phase._tag === 'Sent' ||
  (task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting')

export const waitReason = (project: Project, task: Task): WaitReason => {
  const admission = taskAdmission(project, task)
  if (admission === 'Replaced') return { _tag: 'Replaced' }
  // The ending move is owed by the part (or the parent) that still holds the task.
  if (admission === 'Predecessor')
    return { _tag: 'Predecessor', task: blockingPart(project, task) ?? parentOf(project, task.key)!.key }
  if (admission === 'Contract') return { _tag: 'Contract', parent: parentOf(project, task.key)!.key }
  // A Finished serial part also waits on a predecessor whose started attempt was never
  // observed: its admission is Allowed, but the engine refuses the start until it is reported.
  const [predecessor] = observationWaits(project, task)
  if (predecessor !== undefined) return { _tag: 'Predecessor', task: predecessor }

  const ahead = hostQueueAhead(project, task)
  if (ahead) return { _tag: 'ReviewQueue', ahead }

  // The engine's own order: a paused session cannot take the move at all, because the move
  // needs a live session; the subagent slot is checked after that.
  const staff = nextStaff(project, task)
  const session = staff && latestSession(project, staff)
  if (staff && session?._tag === 'Paused') return { _tag: 'Paused', staff: staff.key }

  if (staff && awaitingSubagent(task) && subagentCapacity(project, staff).freeSubagents === 0)
    return { _tag: 'Capacity', staff: staff.key }

  const attempt = unsettledAttempt(task)
  if (attempt !== undefined) return { _tag: 'Unsettled', task: task.key, attempt }
  return { _tag: 'Ready' }
}

export const staffWaitReason = (project: Project, staff: Staff): StaffWaitReason => {
  const session = latestSession(project, staff)
  if (!session || session._tag === 'Ended') return { _tag: 'NoSession' }
  if (session._tag === 'Paused') return { _tag: 'Paused' }
  if (subagentCapacity(project, staff).freeSubagents === 0) return { _tag: 'Capacity' }
  return { _tag: 'Ready' }
}

// The waiting tasks this staff owes or serves: its role's work, the reviews it takes, and the
// tasks it sends. The page shows each task's own chip; `work wait` prints these rows when
// nothing is due for the session, so a held task is never silent.
export const sessionWaits = (
  project: Project, staff: Staff,
): readonly { readonly task: Task; readonly reason: WaitReason }[] =>
  [...project.tasks.values()].flatMap((task) => {
    if (taskMembership(project, task) !== 'Current') return []
    const reason = waitReason(project, task)
    if (reason._tag === 'Ready' || reason._tag === 'Replaced') return []
    const sender = senderOf(project, task)
    const serves = staffOf(project, taskRole(task))?.key === staff.key ||
      taskReviewStaff(project, task)?.key === staff.key ||
      (sender?._tag === 'Staff' && sender.key === staff.key)
    return serves ? [{ task, reason }] : []
  })

// The duty the line names for a phase; the words use it to say who ends the wait.
export const taskDuty = (task: Task): Party => taskLine[task.phase._tag].owes
