import {
  staffOf, type EventNumber, type Project, type Projection, type Proposal, type StoredEvent, type Task, type TaskKey, type Of,
} from '../schema/project.ts'

// The journal's queue entries, derived once and handed to the fold. A task enters at the
// event that turns ReadyToReview into Reviewing; a release leaves that entry in place.
export type HostQueuePositions = ReadonlyMap<Of<typeof TaskKey>, Of<typeof EventNumber>>

export const hostQueuePositions = (
  events: readonly StoredEvent[], initial: HostQueuePositions = new Map(),
): HostQueuePositions => {
  const positions = new Map(initial)
  for (const event of events) {
    if (event.line === 'Task' && event.from === 'ReadyToReview' && event.move === 'next')
      positions.set(event.key, event.number)
  }
  return positions
}

// The projection carries the queue positions of every review, including a finished part.
export const hostQueuePositionsOf = (project: Projection): HostQueuePositions =>
  new Map(project?.reviewQueue.map(({ task, queuedIn }) => [task, queuedIn]) ?? [])

const hosted = (project: Project, task: Task) => staffOf(project, task.reviewer)?.subagents === 0

const waiting = (project: Project, task: Task) =>
  task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting' && hosted(project, task)

const partsOf = (project: Project, task: Task): readonly Task[] =>
  task.work._tag === 'Parent'
    ? task.work.partition.parts.flatMap(({ task: key }) => {
        const part = project.tasks.get(key)
        return part ? [part] : []
      })
    : []

const entryOf = (task: Task, positions: HostQueuePositions): Of<typeof EventNumber> => {
  const entry = positions.get(task.key)
  if (entry !== undefined) return entry
  return task.phase._tag === 'Reviewing' ? task.phase.assignment.queuedIn : task.changedIn
}

// A part's place is its own queue entry, or, for a split child, the earliest place among its
// parts. That keeps a nested group inside its parent's place.
const partPlace = (
  project: Project, part: Task, positions: HostQueuePositions,
): number | undefined => {
  if (part.work._tag === 'Parent' && queued(project, part, positions))
    return position(project, part, positions)
  const entry = positions.get(part.key)
  if (entry !== undefined) return Number(entry)
  if (waiting(project, part)) return Number(entryOf(part, positions))
  return undefined
}

// A parent sits at its earliest part's entry, so its group keeps that place after the part starts
// or finishes. A Split parent joins the queue once one of its current parts has a place.
const queued = (project: Project, task: Task, positions: HostQueuePositions): boolean => {
  if (!hosted(project, task)) return false
  if (waiting(project, task)) return true
  if (task.work._tag !== 'Parent' || task.phase._tag !== 'Split') return false
  return partsOf(project, task).some((part) => partPlace(project, part, positions) !== undefined)
}

const position = (project: Project, task: Task, positions: HostQueuePositions): number => {
  const own = Number(entryOf(task, positions))
  if (task.work._tag !== 'Parent') return own
  const parts = partsOf(project, task).flatMap((part) => {
    const place = partPlace(project, part, positions)
    return place === undefined ? [] : [place]
  })
  if (!parts.length) return own
  return Math.min(...(task.phase._tag === 'Split' ? parts : [own, ...parts]))
}

const groupChildren = (project: Project, task: Task, positions: HostQueuePositions): readonly Task[] =>
  partsOf(project, task).filter((part) => queued(project, part, positions))
    .sort((left, right) => position(project, left, positions) - position(project, right, positions) ||
      left.changedIn - right.changedIn)

const expand = (
  project: Project, task: Task, positions: HostQueuePositions, seen: Set<Of<typeof TaskKey>>,
): readonly Task[] => {
  if (seen.has(task.key)) return []
  seen.add(task.key)
  return [task, ...groupChildren(project, task, positions)
    .flatMap((child) => expand(project, child, positions, seen))]
}

// The host's queue: a parent and its queued children form one group at the parent's position.
// Dispatch looks for the first ready entry, so an unready parent never holds a slot.
export const hostTaskGroups = (
  project: Project, positions: HostQueuePositions,
): readonly (readonly Task[])[] => {
  const entries = [...project.tasks.values()].filter((task) => queued(project, task, positions))
  const grouped = new Set<Of<typeof TaskKey>>()
  for (const task of entries)
    for (const child of groupChildren(project, task, positions)) grouped.add(child.key)
  const top = entries.filter((task) => !grouped.has(task.key))
    .sort((left, right) => position(project, left, positions) - position(project, right, positions) ||
      left.changedIn - right.changedIn)
  return top.map((task) => expand(project, task, positions, new Set()))
}

export const hostTaskQueue = (
  project: Project, positions: HostQueuePositions,
): readonly Task[] => hostTaskGroups(project, positions).flat()

// Task reviews and proposal reviews share one FIFO. A proposal enters at its
// submission event and waits behind every earlier task group.
export type HostReviewEntry =
  | { readonly _tag: 'Task'; readonly task: Task }
  | { readonly _tag: 'Proposal'; readonly proposal: Proposal }

export const hostReviewQueue = (
  project: Project, positions: HostQueuePositions,
): readonly HostReviewEntry[] => {
  const groups = hostTaskGroups(project, positions)
  const proposals = [...project.proposals.values()]
    .filter(({ phase }) => phase._tag === 'Reviewing' && phase.assignment._tag === 'Waiting')
    .sort((left, right) => left.phase._tag === 'Reviewing' && left.phase.assignment._tag === 'Waiting' &&
      right.phase._tag === 'Reviewing' && right.phase.assignment._tag === 'Waiting'
      ? left.phase.assignment.queuedIn - right.phase.assignment.queuedIn
      : left.changedIn - right.changedIn)
  const merged: HostReviewEntry[] = []
  let index = 0
  for (const proposal of proposals) {
    while (index < groups.length && position(project, groups[index]![0]!, positions) <= proposal.changedIn)
      merged.push(...groups[index++]!.map((task) => ({ _tag: 'Task' as const, task })))
    merged.push({ _tag: 'Proposal', proposal })
  }
  merged.push(...groups.slice(index).flatMap((group) => group.map((task) => ({ _tag: 'Task' as const, task }))))
  return merged
}

const ready = (entry: HostReviewEntry) => entry._tag === 'Proposal'
  ? entry.proposal.phase._tag === 'Reviewing' && entry.proposal.phase.assignment._tag === 'Waiting'
  : entry.task.phase._tag === 'Reviewing' && entry.task.phase.assignment._tag === 'Waiting'

export const nextHostEntry = (
  project: Project, positions: HostQueuePositions,
): HostReviewEntry | undefined => hostReviewQueue(project, positions).find(ready)

export const nextHostReview = (
  project: Project, positions: HostQueuePositions,
): Task | undefined => {
  const entry = nextHostEntry(project, positions)
  return entry?._tag === 'Task' ? entry.task : undefined
}
