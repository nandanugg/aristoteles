import {
  staffOf, taskDepth, taskStandards, type EventNumber, type Project, type Proposal, type Task, type Of,
} from '../schema/project.ts'

// The host's review FIFO is derived in one place, from the waiting items themselves: a
// review's own assignment carries its queue entry, waiting or assigned, and a release keeps
// that entry. Waiting reviews whose guidance parent is the same form one group; the group
// takes its oldest member's entry, so its members queue together behind one fresh review.

const entryOf = (task: Task): Of<typeof EventNumber> | undefined =>
  task.phase._tag === 'Reviewing' ? task.phase.assignment.queuedIn : undefined

const hosted = (project: Project, task: Task) => staffOf(project, task.reviewer)?.subagents === 0

const waiting = (task: Task): boolean =>
  task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'

const assigned = (task: Task): boolean =>
  task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Assigned'

// The guidance node above the task's own review tier: a root reviews its direction under the
// fixed principles, a parent its standards under its direction, a leaf its rules under its
// standards.
const guidanceParent = (project: Project, task: Task): string => {
  const direction = 'direction ' + task.direction.acceptedIn
  const depth = taskDepth(project, task)
  if (depth === 1) return 'principle'
  if (depth === 2) return direction
  return direction + ' standard ' + taskStandards(task).map(({ name }) => name).join(' ')
}

const groupMembers = (project: Project, task: Task): readonly Task[] => {
  const parent = guidanceParent(project, task)
  return [...project.tasks.values()]
    .filter((other) => hosted(project, other) && entryOf(other) !== undefined &&
      guidanceParent(project, other) === parent)
    .sort((left, right) => entryOf(left)! - entryOf(right)!)
}

const proposalEntry = (proposal: Proposal): Of<typeof EventNumber> | undefined =>
  proposal.phase._tag === 'Reviewing' && proposal.phase.assignment._tag === 'Waiting'
    ? proposal.phase.assignment.queuedIn : undefined

export type TaskGroup = Readonly<{
  position: Of<typeof EventNumber>
  head: Task
  members: readonly Task[]
}>

// Dispatchable groups: no member is under review. A group keeps the oldest waiting member's
// entry; its head opens every member in one fresh review.
export const hostTaskGroups = (project: Project): readonly TaskGroup[] => {
  const byParent = new Map<string, Task[]>()
  for (const task of project.tasks.values()) {
    if (!hosted(project, task) || entryOf(task) === undefined) continue
    const parent = guidanceParent(project, task)
    byParent.set(parent, [...(byParent.get(parent) ?? []), task])
  }
  return [...byParent.values()]
    .filter((members) => !members.some(assigned))
    .map((members) => {
      const ordered = [...members].sort((left, right) => entryOf(left)! - entryOf(right)!)
      return { position: entryOf(ordered[0]!)!, head: ordered[0]!, members: ordered }
    })
    .filter(({ members }) => members.every(waiting))
    .sort((left, right) => left.position - right.position)
}

// The group token is its oldest member's entry, including an assigned head, so every assign
// in one dispatch shares it.
export const hostGroupPosition = (project: Project, task: Task): Of<typeof EventNumber> | undefined => {
  const [oldest] = groupMembers(project, task)
  return oldest ? entryOf(oldest) : undefined
}

export const hostGroupRunning = (project: Project, task: Task): 'Running' | 'Idle' =>
  groupMembers(project, task).some(assigned) ? 'Running' : 'Idle'

export const hostTaskQueue = (project: Project): readonly Task[] =>
  hostTaskGroups(project).flatMap(({ members }) => members)

// Task reviews and proposal reviews share one FIFO. A task group keeps one place for all its
// members, and its head is the unit that opens them.
export type HostReviewEntry =
  | { readonly _tag: 'Task'; readonly task: Task }
  | { readonly _tag: 'Proposal'; readonly proposal: Proposal }

export const hostReviewQueue = (project: Project): readonly HostReviewEntry[] => {
  const proposals = [...project.proposals.values()].flatMap((proposal) => {
    const queuedIn = proposalEntry(proposal)
    return queuedIn === undefined ? [] : [{ queuedIn, proposal }]
  })
  const units: ReadonlyArray<{ readonly position: Of<typeof EventNumber>; readonly entries: readonly HostReviewEntry[] }> = [
    ...hostTaskGroups(project).map(({ position, head }) => ({
      position, entries: [{ _tag: 'Task' as const, task: head }],
    })),
    ...proposals.map(({ queuedIn, proposal }) => ({
      position: queuedIn, entries: [{ _tag: 'Proposal' as const, proposal }],
    })),
  ]
  return [...units].sort((left, right) => left.position - right.position).flatMap(({ entries }) => entries)
}

// Dispatch takes the head of the queue; a host without a free subagent slot is refused
// before this point, so every waiting entry is ready.
export const nextHostEntry = (project: Project): HostReviewEntry | undefined => hostReviewQueue(project)[0]

export const nextHostReview = (project: Project): Task | undefined => {
  const head = nextHostEntry(project)
  return head?._tag === 'Task' ? head.task : undefined
}
