// Why a task or a staff row waits: the admission, host queue, capacity, session and attempt
// facts the engine itself checks, in the engine's own order. Nothing here is stored. Every
// journal-derived reason names the subject that owes the ending move (its key), so no such wait
// is silent (B30); a held command guard is an effects-layer transient and is refused, not waited
// on (see the S5 fix report, D8).
import { Schema } from 'effect'
import {
  AttemptNumber, ProposalKey, TaskKey, attemptToObserve, latestSession, observationWaits, parentOf, senderOf, staffOf,
  subagentCapacity, taskAdmission, taskLine, taskMembership, taskReviewStaff, taskRole,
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
// it: its next step is due to its own actor. A Predecessor always names the part that blocks
// this one, so the reason can be read as a contract.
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
  Schema.TaggedStruct('NoSession', {}),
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
    if (admission === 'Contract') return { _tag: 'Contract', parent: parentOf(project, task.key)!.key }
    // A Finished serial part also waits on a predecessor whose started attempt was never
    // observed: its admission is Allowed, but the engine refuses the start until it is reported.
    const [predecessor] = observationWaits(project, task)
    if (predecessor !== undefined) return { _tag: 'Predecessor', task: predecessor }
  }

  const ahead = hostQueueAhead(project, task)
  if (ahead) return { _tag: 'ReviewQueue', ahead }

  // The engine's own order: a paused session cannot take the move at all, because the move
  // needs a live session; a missing or ended session is refused with RetiredSession before
  // the subagent slot is checked.
  const staff = nextStaff(project, task)
  const session = staff && latestSession(project, staff)
  if (staff && session?._tag === 'Paused') return { _tag: 'Paused', staff: staff.key }

  // A start from Sent and a waiting review run in their staff's session; the engine refuses
  // either with RetiredSession when the latest one is missing, still Starting, or ended.
  if ((task.phase._tag === 'Sent' || waitingReview(task)) &&
      (session === undefined || session._tag !== 'Live'))
    return { _tag: 'NoSession' }

  // A waiting review takes a subagent slot: the assign is refused with NoCapacity when the
  // staff has none (core/state/task.ts, case 'Reviewing', move 'assign'). A start from Sent
  // only refuses where:'Subagent', so the staff's own Session start is never held here.
  if (waitingReview(task) && staff && subagentCapacity(project, staff).freeSubagents === 0)
    return { _tag: 'Capacity', staff: staff.key }

  // The report is refused until the earlier attempt is observed, and only a Working attempt
  // owes that report (core/state/task.ts, case 'Working', attemptToObserve).
  if (task.phase._tag === 'Working') {
    const attempt = attemptToObserve(project, task)
    if (attempt !== undefined) return { _tag: 'Unsettled', task: task.key, attempt }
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

// The waiting tasks this staff owes or serves: its role's work, the reviews it takes, and the
// tasks it sends. The page shows each task's own chip; `work wait` prints these rows when
// nothing is due for the session, so a journal-derived held task is never silent.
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
