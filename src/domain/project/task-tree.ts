import { Schema } from 'effect'
import { applicableContract } from './contract.ts'
import type { QuestionRecipient } from './question.ts'
import type { Project } from './records.ts'
import { staffOf } from './staff.ts'
import type { Task } from './task.ts'
import { AttemptNumber, Goal, Name, Rationale, ReadPosition, RoleKey, StaffKey, TaskKey, type Of } from './values.ts'

// Why a task waits: the admission gate plus the queue, capacity, session and attempt facts the
// engine checks, in the engine's own order. The admission answers are a subset of these tags:
// a part that admits starts Ready, and every other admission answer is also the reason it
// waits. Nothing here is stored; the derived wait words and the page read this one list.
export const WaitReason = Schema.Union([
  Schema.TaggedStruct('Ready', {}),
  Schema.TaggedStruct('Replaced', {}),
  Schema.TaggedStruct('Predecessor', { task: TaskKey }),
  Schema.TaggedStruct('Contract', { parent: TaskKey }),
  Schema.TaggedStruct('ReviewQueue', {}),
  Schema.TaggedStruct('Capacity', { staff: StaffKey }),
  Schema.TaggedStruct('Paused', { staff: StaffKey }),
  Schema.TaggedStruct('NoSession', { staff: StaffKey }),
  // A stage whose reviewer role is served by a Human: the person owes the review itself, so
  // there is no session to launch.
  Schema.TaggedStruct('Human', { staff: StaffKey }),
  Schema.TaggedStruct('Unsettled', { task: TaskKey, attempt: AttemptNumber }),
])
export type WaitReason = Of<typeof WaitReason>

export type Admission = Extract<WaitReason['_tag'], 'Ready' | 'Predecessor' | 'Contract' | 'Replaced'>

// A part's order in its parent's partition. A Serial part names the parts it
// follows and whether it needs their finished state or their result; a Parallel
// part relies on the parent's accepted contract for the promises between parts.
export const PartOrder = Schema.Union([
  Schema.TaggedStruct('Independent', {}),
  Schema.TaggedStruct('Serial', {
    after: Schema.NonEmptyArray(TaskKey), needs: Schema.Literals(['Finished', 'Result']),
  }),
  Schema.TaggedStruct('Parallel', {}),
])
// A part is the task its parent owns, its order and the sender's reason for cutting it.
// The child task owns its own name, goal and role; the partition never copies them.
export const Part = Schema.Struct({
  task: TaskKey, order: PartOrder, why: Rationale,
})
export const Partition = Schema.Struct({
  why: Rationale, reviewFit: Rationale, parts: Schema.NonEmptyArray(Part),
})
// The split, join and redistribute input names each new child's own fields, so the fold can
// open it. Only a part's task, order and why are stored on the parent.
export const PartDraft = Schema.Struct({
  task: TaskKey, name: Name, goal: Goal, role: RoleKey, order: PartOrder, why: Rationale,
})
export const PartitionDraft = Schema.Struct({
  why: Rationale, reviewFit: Rationale, parts: Schema.NonEmptyArray(PartDraft),
})
export const partOf = ({ task, order, why }: Of<typeof PartDraft>): Of<typeof Part> => ({ task, order, why })
export const partitionOf = ({ why, reviewFit, parts }: Of<typeof PartitionDraft>): Of<typeof Partition> => {
  const [first, ...rest] = parts
  return { why, reviewFit, parts: [partOf(first), ...rest.map(partOf)] }
}
export type Part = Of<typeof Part>
export type Partition = Of<typeof Partition>
export type PartDraft = Of<typeof PartDraft>
export type PartitionDraft = Of<typeof PartitionDraft>

export const parentOf = (project: Project, child: Of<typeof TaskKey>): Task | undefined =>
  [...project.tasks.values()].find(({ work }) => work._tag === 'Parent' &&
    (work.partition.parts.some(({ task }) => task === child) || work.previous.includes(child)))

export const TASK_DEPTH_CAP = 4

export const taskDepth = (project: Project, task: Task): 1 | 2 | 3 | 4 | 'Invalid' => {
  let node = task
  for (const depth of [1, 2, 3, 4] as const) {
    const parent = parentOf(project, node.key)
    if (!parent) return depth
    node = parent
  }
  return 'Invalid'
}

export const taskMembership = (project: Project, task: Task): 'Current' | 'Replaced' => {
  let node = task
  const seen = new Set([node.key])
  for (;;) {
    const parent = parentOf(project, node.key)
    if (!parent) return 'Current'
    if (seen.has(parent.key) || parent.work._tag !== 'Parent' ||
        !parent.work.partition.parts.some(({ task }) => task === node.key)) return 'Replaced'
    seen.add(parent.key)
    node = parent
  }
}

export const senderOf = (project: Project, task: Task): QuestionRecipient | undefined => {
  const parent = parentOf(project, task.key)
  if (!parent) return { _tag: 'Human' }
  const sender = staffOf(project, parent.role)
  return sender && (sender._tag === 'Human' ? { _tag: 'Human' } : { _tag: 'Staff', key: sender.key })
}

export const finishedParts = (project: Project, parent: Task, closed: readonly Of<typeof TaskKey>[] = []) => {
  if (parent.work._tag !== 'Parent') return undefined
  const ending = new Set(closed)
  const parts: Task[] = []
  for (const { task } of parent.work.partition.parts) {
    const part = project.tasks.get(task)
    if (!part || (part.phase._tag !== 'Done' && part.phase._tag !== 'Dropped' && !ending.has(task))) return undefined
    parts.push(part)
  }
  return parts
}

export const taskDropDisposition = (project: Project, task: Task, read = project.read): 'Immediate' | 'Request' | 'Unavailable' => {
  if (taskMembership(project, task) !== 'Current') return 'Unavailable'
  const { phase } = task
  if (phase._tag === 'Requested') return 'Unavailable'
  if (phase._tag === 'Sent' || phase._tag === 'Raised') return 'Immediate'
  if (phase._tag === 'Working') return 'Request'
  if (phase._tag !== 'Split' && phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') return 'Unavailable'
  // A parent's collection guard covers its parts; a leaf drops its own result phase.
  if (task.work._tag === 'Parent') {
    const parts = finishedParts(project, task)
    if (!parts || parts.some((part) => part.changedIn > read)) return 'Unavailable'
  }
  // Only an assigned parent review holds a child that must stop first.
  return task.work._tag === 'Parent' && phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned'
    ? 'Request' : 'Immediate'
}

export const taskAdmission = (
  project: Project, task: Task, read: Of<typeof ReadPosition> = project.read,
): Admission => {
  if (taskMembership(project, task) !== 'Current') return 'Replaced'
  const parent = parentOf(project, task.key)
  if (!parent) return 'Ready'
  if (parent.work._tag !== 'Parent' || parent.phase._tag !== 'Split') return 'Predecessor'
  if (parent.changedIn > read) return 'Predecessor'
  const ordered = parent.work.partition.parts
  const index = ordered.findIndex((part) => part.task === task.key)
  if (index < 0) return 'Replaced'
  const order = ordered[index]!.order
  if (order._tag === 'Serial') {
    for (const key of order.after) {
      const prior = project.tasks.get(key)
      if (!prior || prior.changedIn > read) return 'Predecessor'
      if (prior.phase._tag === 'Done') continue
      if (order.needs === 'Finished' && prior.phase._tag === 'Dropped') continue
      return 'Predecessor'
    }
    return 'Ready'
  }
  if (order._tag === 'Parallel') return applicableContract(project, parent, read) ? 'Ready' : 'Contract'
  return 'Ready'
}
