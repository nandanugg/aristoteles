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

// A role whose staff has its own subagents takes the review itself; only a hosted one waits.
const queued = (project: Project, task: Task): boolean => hosted(project, task) && entryOf(task) !== undefined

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

const proposalEntry = (proposal: Proposal): Of<typeof EventNumber> | undefined =>
  proposal.phase._tag === 'Reviewing' && proposal.phase.assignment._tag === 'Waiting'
    ? proposal.phase.assignment.queuedIn : undefined

export type TaskGroup = Readonly<{ position: Of<typeof EventNumber>; members: readonly Task[] }>

// Waiting reviews grouped under their guidance parent, groups in queue order. A group keeps
// the oldest entry among its reviews still in Reviewing, so the member it is serving holds
// the group's place and the rest of it queues there.
export const hostTaskGroups = (project: Project): readonly TaskGroup[] => {
  const groups = new Map<string, Task[]>()
  for (const task of project.tasks.values()) {
    if (!queued(project, task)) continue
    const parent = guidanceParent(project, task)
    groups.set(parent, [...(groups.get(parent) ?? []), task])
  }
  return [...groups.values()]
    .map((members) => {
      const ordered = [...members].sort((left, right) => entryOf(left)! - entryOf(right)!)
      return { position: entryOf(ordered[0]!)!, members: ordered.filter(waiting) }
    })
    .filter(({ members }) => members.length > 0)
    .sort((left, right) => left.position - right.position)
}

export const hostTaskQueue = (project: Project): readonly Task[] =>
  hostTaskGroups(project).flatMap(({ members }) => members)

// Task reviews and proposal reviews share one FIFO. A proposal waits on its own entry;
// a task group keeps one place for all its members.
export type HostReviewEntry =
  | { readonly _tag: 'Task'; readonly task: Task }
  | { readonly _tag: 'Proposal'; readonly proposal: Proposal }

export const hostReviewQueue = (project: Project): readonly HostReviewEntry[] => {
  const proposals = [...project.proposals.values()].flatMap((proposal) => {
    const queuedIn = proposalEntry(proposal)
    return queuedIn === undefined ? [] : [{ queuedIn, proposal }]
  })
  const units: ReadonlyArray<{ readonly position: Of<typeof EventNumber>; readonly entries: readonly HostReviewEntry[] }> = [
    ...hostTaskGroups(project).map(({ position, members }) => ({
      position, entries: members.map((task) => ({ _tag: 'Task' as const, task })),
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
