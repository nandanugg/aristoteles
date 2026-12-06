import { Effect, Schema } from 'effect'
import { applicableContract } from './contract.ts'
import { Fact, factValueWords } from './direction.ts'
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
  // The run's own budget is spent: the owner raises it, adds to it, takes as is, or drops.
  Schema.TaggedStruct('Budget', {}),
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
// A part is the task its parent owns, its order, and the sender's reason for cutting it.
// The child task owns its own name, goal, role and facts; the partition never copies them.
export const Part = Schema.Struct({
  task: TaskKey, order: PartOrder, why: Rationale,
})
export const Partition = Schema.Struct({
  why: Rationale, reviewFit: Rationale, parts: Schema.Array(Part),
})
// The split, join and redistribute input names each new child's own fields, so the fold can
// open it. A part names the fact values it was generated for. Only a part's task, order, why
// and facts are stored on the parent.
export const PartDraft = Schema.Struct({
  task: TaskKey, name: Name, goal: Goal, role: RoleKey, order: PartOrder, why: Rationale,
  facts: Schema.Array(Fact).check(Schema.makeFilter((facts) =>
    new Set(facts.map(({ name }) => name)).size === facts.length))
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
})
export const PartitionDraft = Schema.Struct({
  why: Rationale, reviewFit: Rationale, parts: Schema.NonEmptyArray(PartDraft),
})
export const partOf = ({ task, order, why }: Of<typeof PartDraft>): Of<typeof Part> =>
  ({ task, order, why })
// A child inherits its parent's facts; the part's own facts override a same-name parent fact.
export const childFacts = (
  parent: Pick<Task, 'facts'>, part: Pick<PartDraft, 'facts'>,
): readonly Of<typeof Fact>[] => {
  const facts = new Map(parent.facts.map((fact) => [fact.name, fact]))
  for (const fact of part.facts) facts.set(fact.name, fact)
  return [...facts.values()]
}
export const partitionOf = (
  { why, reviewFit, parts }: { why: Of<typeof Rationale>; reviewFit: Of<typeof Rationale>; parts: readonly Of<typeof PartDraft>[] },
): Of<typeof Partition> => ({ why, reviewFit, parts: parts.map(partOf) })
export type Part = Of<typeof Part>
export type Partition = Of<typeof Partition>
export type PartDraft = Of<typeof PartDraft>
export type PartitionDraft = Of<typeof PartitionDraft>

// A run's item identity is its fact values. The stage returns the change set with one entry
// per item; two entries with the same facts name the same item.
export const itemFacts = (facts: readonly Of<typeof Fact>[]): Of<typeof Rationale> =>
  Rationale.make(JSON.stringify(facts.map(({ name, value }) => [String(name), factValueWords(value)] as [string, string])
    .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1
      : left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0)))

export const parentOf = (project: Project, child: Of<typeof TaskKey>): Task | undefined =>
  [...project.tasks.values()].find(({ work }) => work._tag === 'Parent' &&
    (work.partition.parts.some(({ task }) => task === child) || work.previous.includes(child)))

// A run names its previous run in the `basis` fact. The value is a task key; a run is a root
// task, so a nested part's `basis` fact is ordinary item data, never a run link.
export const taskBasis = (task: Task): Of<typeof TaskKey> | undefined => {
  const value = task.facts.find(({ name }) => name === 'basis')?.value
  return value !== undefined && Schema.is(TaskKey)(value) ? TaskKey.make(value) : undefined
}

export type TaskBasis =
  | { readonly _tag: 'None' }
  | { readonly _tag: 'Unavailable'; readonly why: Of<typeof Rationale> }
  | { readonly _tag: 'Present'; readonly run: Task; readonly parts: ReadonlyMap<Of<typeof TaskKey>, Task> }

// The basis run a root task names, resolved to its current Done item results.
export const taskBasisRun = (project: Project, task: Task): TaskBasis => {
  if (parentOf(project, task.key) !== undefined) return { _tag: 'None' }
  if (!task.facts.some(({ name }) => name === 'basis')) return { _tag: 'None' }
  const key = taskBasis(task)
  if (key === undefined)
    return { _tag: 'Unavailable', why: Rationale.make('A run needs a current Done basis run. Name its key in the basis fact.') }
  const run = project.tasks.get(key)
  if (!run)
    return { _tag: 'Unavailable', why: Rationale.make('A run needs a current Done basis run. Name its key in the basis fact.') }
  if (run.key === task.key)
    return { _tag: 'Unavailable', why: Rationale.make('A run cannot use itself as its basis.') }
  if (run.phase._tag !== 'Done')
    return { _tag: 'Unavailable', why: Rationale.make('The basis run is not Done.') }
  if (parentOf(project, run.key) !== undefined)
    return { _tag: 'Unavailable', why: Rationale.make('The basis must be a root run.') }
  if (taskMembership(project, run) !== 'Current')
    return { _tag: 'Unavailable', why: Rationale.make('The basis run was replaced.') }
  if (run.work._tag !== 'Parent')
    return { _tag: 'Unavailable', why: Rationale.make('The basis run has no item results.') }
  const parts = new Map<Of<typeof TaskKey>, Task>()
  for (const part of run.work.partition.parts) {
    const item = project.tasks.get(part.task)
    if (item) parts.set(part.task, item)
  }
  // A run's carried items live only in `previous`, never in its stored partition. Its Done
  // collection names every item it finished, so a later run can carry an item this run carried.
  if (run.phase._tag === 'Done' && run.phase.result._tag === 'CollectedResults')
    for (const { task: key } of run.phase.result.results) {
      if (parts.has(key)) continue
      const item = project.tasks.get(key)
      if (item) parts.set(key, item)
    }
  return { _tag: 'Present', run, parts }
}

// The unchanged items a parent carries: keys kept in `previous` that name an item of its basis
// run whose own result still stands. No task is opened and no tokens are spent on them.
export const carriedKeys = (project: Project, task: Task): readonly Of<typeof TaskKey>[] => {
  if (task.work._tag !== 'Parent') return []
  const basis = taskBasisRun(project, task)
  if (basis._tag !== 'Present') return []
  return [...new Set(task.work.previous.filter((key) => basis.parts.has(key)))]
}

// The carried items whose basis Done result still stands, in the order the parent recorded them.
export const carriedResults = (project: Project, task: Task): readonly Task[] => {
  const results: Task[] = []
  for (const key of carriedKeys(project, task)) {
    const part = project.tasks.get(key)
    if (part?.phase._tag === 'Done' && taskMembership(project, part) === 'Current') results.push(part)
  }
  return results
}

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
