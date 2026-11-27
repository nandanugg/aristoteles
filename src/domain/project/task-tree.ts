import { Schema } from 'effect'
import { DirectionVersion } from './direction.ts'
import type { Project } from './records.ts'
import { staffOf } from './staff.ts'
import type { Task } from './task.ts'
import { Goal, Name, Rationale, ReadPosition, RoleKey, StaffKey, StagePosition, TaskKey, type Of } from './values.ts'

export const StageRange = Schema.Struct({ first: StagePosition, last: StagePosition })
  .check(Schema.makeFilter(({ first, last }) => first <= last))
export const StageAttachment = Schema.Struct({
  at: StagePosition, direction: DirectionVersion, stage: StagePosition,
})
export const StageDependency = Schema.Union([
  Schema.TaggedStruct('Serial', {}),
  Schema.TaggedStruct('Parallel', { dependsOn: Schema.Array(TaskKey) }),
])
export const Part = Schema.Struct({
  task: TaskKey, name: Name, goal: Goal, role: RoleKey,
  range: StageRange, dependency: StageDependency, why: Rationale,
})
export const Partition = Schema.Struct({
  why: Rationale, reviewFit: Rationale, parts: Schema.Array(Part).check(Schema.isMinLength(2)),
})
export type Part = Of<typeof Part>
export type Partition = Of<typeof Partition>

export const parentOf = (project: Project, child: Of<typeof TaskKey>): Task | undefined =>
  [...project.tasks.values()].find(({ phase }) => phase._tag === 'Split' &&
    (phase.partition.parts.some(({ task }) => task === child) || phase.previous.includes(child)))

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
    if (seen.has(parent.key) || parent.phase._tag !== 'Split' ||
        !parent.phase.partition.parts.some(({ task }) => task === node.key)) return 'Replaced'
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

export const stagePositions = (task: Pick<Task, 'stages' | 'omitted'>) =>
  task.stages.map((_, index) => StagePosition.make(index + 1)).filter((position) => !task.omitted.includes(position))
export const activeStages = (task: Pick<Task, 'stages' | 'omitted'>) =>
  stagePositions(task).map((position) => task.stages[position - 1]!)
export const partStages = (task: Pick<Task, 'stages' | 'omitted'>, { range }: Part) =>
  stagePositions(task).filter((position) => position >= range.first && position <= range.last)

export const taskAdmission = (project: Project, task: Task, read: Of<typeof ReadPosition> = project.read): 'Allowed' | 'NeedsSplit' | 'Predecessor' | 'Parallel' | 'Replaced' => {
  if (taskMembership(project, task) !== 'Current') return 'Replaced'
  if (activeStages(task).some(({ role }) => role !== task.role)) return 'NeedsSplit'
  const parent = parentOf(project, task.key)
  if (!parent) return 'Allowed'
  if (parent.phase._tag !== 'Split') return 'Replaced'
  if (parent.changedIn > read) return 'Predecessor'
  for (const part of parent.phase.partition.parts) {
    if (part.task === task.key) return part.dependency._tag === 'Parallel' ? 'Parallel' : 'Allowed'
    const prior = project.tasks.get(part.task)
    if (prior?.phase._tag !== 'Done' || prior.changedIn > read) return 'Predecessor'
  }
  return 'Replaced'
}
