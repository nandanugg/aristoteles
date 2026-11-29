import { Schema } from 'effect'
import { applicableContract, coversDependency } from './contract.ts'
import type { Project } from './records.ts'
import { staffOf } from './staff.ts'
import type { Task } from './task.ts'
import { Goal, Name, Rationale, ReadPosition, RoleKey, StaffKey, TaskKey, type Of } from './values.ts'

export const StageDependency = Schema.Union([
  Schema.TaggedStruct('Serial', { dependsOn: Schema.Array(TaskKey) }),
  Schema.TaggedStruct('Parallel', { dependsOn: Schema.Array(TaskKey) }),
])
export const Part = Schema.Struct({
  task: TaskKey, name: Name, goal: Goal, role: RoleKey,
  dependency: StageDependency, why: Rationale,
})
export const Partition = Schema.Struct({
  why: Rationale, reviewFit: Rationale, parts: Schema.NonEmptyArray(Part),
})
export type Part = Of<typeof Part>
export type Partition = Of<typeof Partition>

export const parentOf = (project: Project, child: Of<typeof TaskKey>): Task | undefined =>
  [...project.tasks.values()].find(({ work }) => work._tag === 'Parent' &&
    (work.partition.parts.some(({ task }) => task === child) || work.previous.includes(child)))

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

export const senderOf = (project: Project, task: Task):
  { readonly _tag: 'Human' } | { readonly _tag: 'Staff'; readonly key: Of<typeof StaffKey> } | undefined => {
  const parent = parentOf(project, task.key)
  if (!parent) return { _tag: 'Human' }
  const sender = staffOf(project, parent.role)
  return sender && { _tag: 'Staff', key: sender.key }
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
  if (phase._tag === 'Sent' || phase._tag === 'Raised') return 'Immediate'
  if (phase._tag === 'Working') return phase.drop._tag === 'None' ? 'Request' : 'Unavailable'
  if (phase._tag !== 'Split' && phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') return 'Unavailable'
  const parts = finishedParts(project, task)
  if (!parts || parts.some((part) => part.changedIn > read)) return 'Unavailable'
  if (phase._tag !== 'Reviewing' || phase.assignment._tag === 'Waiting') return 'Immediate'
  return 'drop' in phase.assignment && phase.assignment.drop._tag !== 'None' ? 'Unavailable' : 'Request'
}

export type Admission = 'Allowed' | 'Predecessor' | 'Contract' | 'Replaced'

export const taskAdmission = (
  project: Project, task: Task, read: Of<typeof ReadPosition> = project.read,
): Admission => {
  if (taskMembership(project, task) !== 'Current') return 'Replaced'
  const parent = parentOf(project, task.key)
  if (!parent) return 'Allowed'
  if (parent.work._tag !== 'Parent' || parent.phase._tag !== 'Split') return 'Predecessor'
  if (parent.changedIn > read) return 'Predecessor'
  const ordered = parent.work.partition.parts
  const index = ordered.findIndex((part) => part.task === task.key)
  if (index < 0) return 'Replaced'
  const dependency = ordered[index]!.dependency
  if (dependency._tag === 'Serial') {
    for (const part of ordered.slice(0, index)) {
      const prior = project.tasks.get(part.task)
      const needsResult = dependency.dependsOn.includes(part.task)
      if (!prior || prior.changedIn > read ||
          (prior.phase._tag !== 'Done' && (prior.phase._tag !== 'Dropped' || needsResult))) return 'Predecessor'
    }
    return 'Allowed'
  }
  // A dependent parallel part also needs the accepted promises that cover its exact edge.
  for (const key of dependency.dependsOn) {
    const prior = project.tasks.get(key)
    if (!prior || prior.phase._tag === 'Dropped') return 'Predecessor'
  }
  if (dependency.dependsOn.length > 0) {
    const contract = applicableContract(project, parent, read)
    if (!contract || coversDependency(contract, task.key, dependency.dependsOn) !== 'Covered') return 'Contract'
  }
  return 'Allowed'
}
