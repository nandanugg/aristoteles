// Why a task or a staff row waits: the admission, host queue, capacity, session and attempt
// facts the engine itself checks, in the engine's own order. Nothing here is stored. Every
// journal-derived reason names the subject that owes the ending move (its key), so no such wait
// is silent (B30); a held command guard is an effects-layer transient and is refused, not waited
// on (see the S5 fix report, D8).
import {
  TaskKey, activeRunCount, attemptToDrop, attemptToObserve, latestSession, parentOf, runConcurrency, runRoot, senderOf,
  staffOf, subagentCapacity, taskDropDisposition, taskLine, taskMembership, taskReviewStaff, taskReviewer, taskRole,
  taskStart, unsettledAttempt,
  type Of, type Party, type Project, type Staff, type StoredEvent, type Task, type Timestamp, type WaitReason,
} from '../../schema/project.ts'
import { hostRunningGroupFor, nextHostEntry } from '../../state/host-review.ts'
import { runBudgetStatus } from './usage.ts'

// A staff row's own wait: its session must be live before its staff can work, and a paused
// session holds its work. Capacity is the last condition because a full staff can still show
// its paused or missing session. The staff row reuses the task wait shapes, so a new field on
// one can never drift from the other.
export type StaffWaitReason = Extract<WaitReason, { _tag: 'Ready' | 'NoSession' | 'Paused' | 'Capacity' }>

const subagentFull = (project: Project, staff: Staff): boolean => {
  const limit = staff.subagents._tag === 'Present' ? Number(staff.subagents.count) : 0
  return Number(subagentCapacity(project, staff).usedSubagents) >= limit
}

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

// Whether an earlier host review holds this waiting hosted task. A waiting member of a running
// group waits behind its own group's assigned review, which keeps the group's place but is no
// longer dispatchable. Otherwise the task is held when the first waiting entry is not its own
// group's head; a running review before that entry does not hold it while the host has a free
// slot. The queue's order is shown by the derived list, not carried by this reason.
const hostQueueWait = (project: Project, task: Task): boolean => {
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Waiting') return false
  if (staffOf(project, taskReviewer(task))?.subagents._tag !== 'None') return false
  if (hostRunningGroupFor(project, task)) return true
  const head = nextHostEntry(project)
  if (head === undefined) return false
  return head._tag !== 'Task' || head.task.key !== task.key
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

export const waitReason = (
  project: Project, task: Task, events?: readonly StoredEvent[], now?: Of<typeof Timestamp>,
): WaitReason => {
  const start = taskStart(project, task)
  const admission = start.admission
  if (admission === 'Replaced') return { _tag: 'Replaced' }
  // A dropped task is no longer on the work line. It still waits on its sender while the
  // started attempt's finding is missing, because a Serial Finished successor may not start.
  if (task.phase._tag === 'Dropped') {
    const attempt = unsettledAttempt(task)
    return attempt === undefined ? { _tag: 'Ready' } : { _tag: 'Unsettled', task: task.key, attempt }
  }
  // A part of a run raised for its spent budget waits on the owner, not on a predecessor.
  const parent = parentOf(project, task.key)
  if (task.phase._tag === 'Sent' && parent?.phase._tag === 'Raised' && parent.phase.cause._tag === 'Budget')
    return { _tag: 'Budget' }
  // Admission is the start gate: the engine checks it on the move out of Sent, so only a
  // Sent part waits on a predecessor or a contract here.
  if (task.phase._tag === 'Sent') {
    // Admission answers Predecessor for the part a Serial order still holds: the wait names
    // the first followed part that is missing from that order's finished state.
    if (admission === 'Predecessor') return { _tag: 'Predecessor', task: blockingPredecessor(project, task) }
    if (admission === 'Contract') return { _tag: 'Contract', parent: parentOf(project, task.key)!.key }
    // A Finished serial part also waits on a predecessor whose started attempt was never
    // observed: its admission is Ready, but the engine refuses the start until it is reported.
    const [predecessor] = start.observation
    if (predecessor !== undefined) return { _tag: 'Predecessor', task: predecessor }
  }

  if (hostQueueWait(project, task)) return { _tag: 'ReviewQueue' }

  // The engine's own order: a paused session cannot take the move at all, because the move
  // needs a live session; a missing or ended session is refused with RetiredSession before
  // the subagent slot is checked.
  const staff = nextStaff(project, task)
  const session = staff && latestSession(project, staff)
  if (staff && session?._tag === 'Paused') return { _tag: 'Paused', staff: staff.key }

  // A start from Sent and a waiting review run in their staff's session; the engine refuses
  // either with RetiredSession when the latest one is missing, still Starting, or ended.
  if ((task.phase._tag === 'Sent' || waitingReview(task)) &&
      (session === undefined || session._tag !== 'Live')) {
    // Staffing covers every project role, so the sent task or its review always names the
    // staff whose session the owner launches.
    if (!staff) throw new Error(`A NoSession wait without a staff: ${task.key}`)
    return { _tag: 'NoSession', staff: staff.key }
  }

  // A waiting review takes a subagent slot: the assign is refused with NoCapacity when the
  // staff has none (core/state/task.ts, case 'Reviewing', move 'assign'). A start from Sent
  // only refuses where:'Subagent', so the staff's own Session start is never held here.
  if (waitingReview(task) && staff && subagentFull(project, staff))
    return { _tag: 'Capacity', staff: staff.key }

  // A run's own settings hold its items: the pickup is refused at its concurrency limit
  // (NoCapacity) or when its budget is spent (Raised(Budget) is the owner's way out).
  if (task.phase._tag === 'Sent' && staff) {
    const root = runRoot(project, task)
    const limit = runConcurrency(root)
    if (limit !== undefined && activeRunCount(project, root) >= limit)
      return { _tag: 'Capacity', staff: staff.key }
  }
  if (task.phase._tag === 'Sent' && events !== undefined && events.length > 0
      && runBudgetStatus(project, task, events, now).spent._tag === 'Used')
    return { _tag: 'Budget' }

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
  if (!session || session._tag === 'Starting' || session._tag === 'Ended') return { _tag: 'NoSession', staff: staff.key }
  if (session._tag === 'Paused') return { _tag: 'Paused', staff: staff.key }
  if (subagentFull(project, staff)) return { _tag: 'Capacity', staff: staff.key }
  return { _tag: 'Ready' }
}

// The waiting tasks this staff owes or serves: its role's work, the reviews it takes, and the
// tasks it sends. The page shows each task's own chip; `work wait` prints these rows when
// nothing is due for the session, so a journal-derived held task is never silent.
export const sessionWaits = (
  project: Project, staff: Staff, events?: readonly StoredEvent[],
): readonly { readonly task: Task; readonly reason: WaitReason }[] =>
  [...project.tasks.values()].flatMap((task) => {
    if (taskMembership(project, task) !== 'Current') return []
    const reason = waitReason(project, task, events)
    if (reason._tag === 'Ready' || reason._tag === 'Replaced') return []
    const sender = senderOf(project, task)
    // A dropped task is off the work and review lines; only its sender still owes the settle.
    const serves = task.phase._tag === 'Dropped'
      ? sender?._tag === 'Staff' && sender.key === staff.key
      : staffOf(project, taskRole(task))?.key === staff.key ||
        taskReviewStaff(project, task)?.key === staff.key ||
        (sender?._tag === 'Staff' && sender.key === staff.key)
    return serves ? [{ task, reason }] : []
  })

// The duty the line names for a phase; the words use it to say who ends the wait. A
// requested stop is the staff's whose session runs its work. A dropped task whose attempt is
// unsettled owes its sender the finding; once settled it owes nobody. The phase rows name no
// default where the phase's own data decides.
export const taskDuty = (task: Task): Party => task.phase._tag === 'Requested'
  ? 'Staff'
  : task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined
    ? 'Sender'
    : taskLine[task.phase._tag].owes

// The effective duty a current task owes: a replaced part is off the line, so its phase's
// row duty is history, not a move. `taskDuty` keeps the raw row answer for that history.
export const taskDutyOf = (project: Project, task: Task): Party =>
  taskMembership(project, task) === 'Current' ? taskDuty(task) : 'None'

// A destination drop of a started attempt needs its finding; a stop request does not.
// A replaced task is off the line, so neither its phase nor its raw record asks a finding.
export const dropRequiresFinding = (project: Project, task: Task): boolean =>
  taskMembership(project, task) !== 'Current' ? false
    : task.phase._tag === 'Dropped'
      ? unsettledAttempt(task) !== undefined
      : taskDropDisposition(project, task) === 'Immediate' && attemptToDrop(project, task) !== undefined
