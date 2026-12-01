// Why a task or a staff row waits: the admission, host queue, capacity, session and attempt
// facts the engine itself checks, in the engine's own order. Nothing here is stored.
import { Schema } from 'effect'
import {
  AttemptNumber, TaskKey, attemptToObserve, latestSession, observationWaits, parentOf, staffOf,
  subagentCapacity, taskAdmission, taskReviewStaff, taskRole, type Of, type Project, type Staff, type Task,
} from '../../schema/project.ts'
import { hostReviewQueue } from '../../state/host-review.ts'

// The first condition the engine would meet. A task that is Ready has no condition holding
// it: its next step is due to its own actor. A Predecessor always names the part that blocks
// this one, so the reason can be read as a contract.
export const WaitReason = Schema.Union([
  Schema.TaggedStruct('Ready', {}),
  Schema.TaggedStruct('Replaced', {}),
  Schema.TaggedStruct('Predecessor', { task: TaskKey }),
  Schema.TaggedStruct('Contract', {}),
  // The queue condition names what holds the task, not the queue entry's event number; the
  // staff screen's queue list is where a rank is shown.
  Schema.TaggedStruct('ReviewQueue', {}),
  Schema.TaggedStruct('Capacity', {}),
  Schema.TaggedStruct('Paused', {}),
  Schema.TaggedStruct('NoSession', {}),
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

// A review still waiting for its assignment: only the assign takes a session and a subagent
// slot (core/state/task.ts, case 'Reviewing', move 'assign').
const waitingReview = (task: Task): boolean =>
  task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'

// The predecessor a Serial order holds its part on: the first followed part that is not in
// the state admission requires — absent, changed after the read, or not finished the way
// the order needs it (src/domain/project/task-tree.ts, taskAdmission). Admission answers
// Predecessor only for a Sent current part in its parent's Split partition, so that order
// and its first followed key are the invariant asserted here. The other admission branches
// are each unreachable for a folded journal, for its own reason: the pre-order branch needs
// a read older than the parent's last change (task-tree.ts:101), and a folded Project reads
// at its last event; the non-Split branch needs a parent that has left Split
// (task-tree.ts:100), and a Split cannot be left with an unfinished part — both exits, drop
// (task-tree.ts:84-86) and collect (core/state/parent-review.ts:473-474), require every
// part Done or Dropped (task-tree.ts:65-74) — while a Sent part is unfinished. The throw
// marks that invariant rather than inventing a blocking key.
const blockingPredecessor = (project: Project, task: Task): Of<typeof TaskKey> => {
  const parent = parentOf(project, task.key)
  const order = parent?.work._tag === 'Parent'
    ? parent.work.partition.parts.find(({ task: key }) => key === task.key)?.order
    : undefined
  if (order?._tag !== 'Serial') throw new Error(`A Predecessor wait without a serial order: ${task.key}`)
  const { after, needs } = order
  const blocker = after.find((key) => {
    const prior = project.tasks.get(key)
    if (prior === undefined || prior.changedIn > project.read) return true
    if (prior.phase._tag === 'Done') return false
    return needs !== 'Finished' || prior.phase._tag !== 'Dropped'
  })
  return blocker ?? after[0]!
}

export const waitReason = (project: Project, task: Task): WaitReason => {
  const admission = taskAdmission(project, task)
  if (admission === 'Replaced') return { _tag: 'Replaced' }
  // Admission is the start gate: the engine checks it on the move out of Sent, so only a
  // Sent part waits on a predecessor or a contract here.
  if (task.phase._tag === 'Sent') {
    // Admission answers Predecessor for the part a Serial order still holds: the wait names
    // the first followed part that is missing from that order's finished state.
    if (admission === 'Predecessor') return { _tag: 'Predecessor', task: blockingPredecessor(project, task) }
    if (admission === 'Contract') return { _tag: 'Contract' }
    // A Finished serial part also waits on a predecessor whose started attempt was never
    // observed: its admission is Allowed, but the engine refuses the start until it is reported.
    const [predecessor] = observationWaits(project, task)
    if (predecessor !== undefined) return { _tag: 'Predecessor', task: predecessor }
  }

  const queue = waitingInHostQueue(project, task)
  if (queue) return { _tag: 'ReviewQueue' }

  // The engine's own order: a paused session cannot take the move at all, because the move
  // needs a live session; a missing or ended session is refused with RetiredSession before
  // the subagent slot is checked.
  const staff = nextStaff(project, task)
  const session = staff && latestSession(project, staff)
  if (session?._tag === 'Paused') return { _tag: 'Paused' }

  // A start from Sent and a waiting review run in their staff's session; the engine refuses
  // either with RetiredSession when the latest one is missing, still Starting, or ended.
  if ((task.phase._tag === 'Sent' || waitingReview(task)) &&
      (session === undefined || session._tag !== 'Live'))
    return { _tag: 'NoSession' }

  // A waiting review takes a subagent slot: the assign is refused with NoCapacity when the
  // staff has none (core/state/task.ts, case 'Reviewing', move 'assign'). A start from Sent
  // only refuses where:'Subagent', so the staff's own Session start is never held here.
  if (waitingReview(task) && staff && subagentCapacity(project, staff).freeSubagents === 0)
    return { _tag: 'Capacity' }

  // The report is refused until the earlier attempt is observed, and only a Working attempt
  // owes that report (core/state/task.ts, case 'Working', attemptToObserve).
  if (task.phase._tag === 'Working') {
    const attempt = attemptToObserve(project, task)
    if (attempt !== undefined) return { _tag: 'Unsettled', attempt }
  }
  return { _tag: 'Ready' }
}

export const staffWaitReason = (project: Project, staff: Staff): StaffWaitReason => {
  const session = latestSession(project, staff)
  // Only a Live session takes a move (the engine refuses RetiredSession otherwise), so a
  // missing, still Starting, or ended latest session leaves the staff without one.
  if (!session || session._tag === 'Starting' || session._tag === 'Ended') return { _tag: 'NoSession' }
  if (session._tag === 'Paused') return { _tag: 'Paused' }
  if (subagentCapacity(project, staff).freeSubagents === 0) return { _tag: 'Capacity' }
  return { _tag: 'Ready' }
}
