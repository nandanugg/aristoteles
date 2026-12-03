import { Result, Schema } from 'effect'
import {
  DirectionVersion, Part, partOf, Rationale, acceptedVersion, actorFor, liveSession, parentOf, refuse, responsibilityOf, roleOf, sameActor, staffingVersion,
  senderOf, taskDepth, type Of, type PartDraft, type PartitionDraft, type Project,
  type ReadPosition, type Refusal, type StoredActor, type Task, type TaskEvent,
} from '../schema/project.ts'

const versionsEqual = Schema.toEquivalence(DirectionVersion)
const invalid = (why: string) => Result.fail(refuse('InvalidInput', Rationale.make(why)))
const stale = () => Result.fail(refuse('Stale', Rationale.make('Read the current task partition and its parts again.')))

export const acceptedDirection = (project: Project, direction: Of<typeof DirectionVersion>, read: Of<typeof ReadPosition>) => {
  if (direction.acceptedIn > read) return undefined
  for (const { phase, basis, subject } of project.proposals.values()) {
    if (phase._tag === 'Accepted' && subject.value._tag === 'Direction' && basis._tag === 'Version' &&
        basis.version.acceptedIn === direction.acceptedIn) return undefined
  }
  return [...project.proposals.values()].find((proposal) => {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') return false
    return versionsEqual({ number: version.number, acceptedIn: version.acceptedIn, value: version.value }, direction)
  })
}

export const checkSender = (
  project: Project, task: Task, actor: StoredActor, read: Of<typeof ReadPosition>, owner = false,
): Result.Result<void, Refusal> => {
  const acting = actorFor(project, actor)
  const sender = senderOf(project, task)
  if (owner ? actor._tag !== 'Human' : (!acting || !sender || !sameActor(sender, acting)))
    return Result.fail(refuse('WrongActor', Rationale.make('Use the current sender for this task.')))
  const parent = parentOf(project, task.key)
  const session = actor._tag === 'Session' ? liveSession(project, actor.key) : undefined
  if (actor._tag === 'Session' && !session)
    return Result.fail(refuse('RetiredSession', Rationale.make('Use the current live sender session.')))
  // The staffing plan takes effect on Project.apply immediately after its acceptance.
  const unread = staffingVersion(project)
  const staffingUnread = unread !== undefined && unread.acceptedIn >= read
  if ((session && session.changedIn > read) || (parent && (parent.changedIn > read || staffingUnread)))
    return Result.fail(refuse('Stale', Rationale.make('Read the current task partition, staffing, and session before acting.')))
  return Result.succeed(undefined)
}

export const childDraft = (parent: Task, part: PartDraft) => ({
  name: part.name, goal: part.goal, role: part.role, reviewer: parent.reviewer,
  direction: parent.direction, facts: parent.facts,
})

const equalPart = Schema.toEquivalence(Part)

// The stored part is the draft's own task, order and why; the child owns its name, goal and
// role, so a correction to the child never disagrees with the parent's partition.
const samePart = (stored: Part, draft: PartDraft): boolean => equalPart(stored, partOf(draft))

const replaceable = (task: Task) => task.phase._tag === 'Dropped' ||
  task.phase._tag === 'Sent' ||
  (task.phase._tag === 'Raised' && task.phase.retained._tag === 'NoResult')

export const validatePartition = (
  project: Project, task: Task, partition: PartitionDraft, read: Of<typeof ReadPosition>,
  move: Extract<TaskEvent, { move: 'open' | 'split' | 'redistribute' | 'joinParts' }>['move'],
): Result.Result<PartitionDraft, Refusal> => {
  const depth = taskDepth(project, task)
  if (depth === 4 || depth === 'Invalid') return invalid('A task tree has at most four levels.')
  const prior = project.tasks.get(task.key)?.work
  const old = prior?._tag === 'Parent' ? prior.partition.parts : []
  if (move === 'joinParts' && partition.parts.length >= old.length)
    return invalid('Join adjacent parts into fewer parts.')
  if (move === 'redistribute' && partition.parts.length !== old.length)
    return invalid('Redistribute the same number of parts.')
  if (old.length === partition.parts.length && old.every((part, index) => samePart(part, partition.parts[index]!)))
    return invalid('Change the current partition.')
  const earlier = new Set<Task['key']>()
  for (const part of partition.parts) {
    if (part.task === task.key || earlier.has(part.task))
      return invalid('Give each part a distinct task key.')
    const role = roleOf(project, part.role)
    const responsibility = role && responsibilityOf(project, role.key)
    if (!role || !responsibility || responsibility.acceptedIn > read) return stale()
    if (part.order._tag === 'Serial') {
      const { after } = part.order
      if (new Set(after).size !== after.length || after.some((key) => !earlier.has(key)))
        return invalid('Serial order must name earlier distinct parts.')
    }
    earlier.add(part.task)
    const recorded = project.tasks.get(part.task)
    if (!recorded) continue
    const previous = old.find(({ task }) => task === part.task)
    if (!previous || !samePart(previous, part) || recorded.phase._tag === 'Dropped')
      return invalid('Use a fresh key for a changed part or for work replacing a dropped task.')
    // A child's name, goal and role belong to the child; the partition only places it.
    if (recorded.name !== part.name || recorded.goal !== part.goal || recorded.role !== part.role)
      return invalid('Correct an existing child through its own back; the partition only places it.')
    if (recorded.changedIn > read) return stale()
  }
  for (const [index, part] of old.entries()) {
    const record = project.tasks.get(part.task)
    if (!record || record.changedIn > read) return stale()
    if (!replaceable(record) && old.slice(0, index + 1).some((prior, before) =>
      !partition.parts[before] || !samePart(prior, partition.parts[before]!)))
      return invalid('Keep active and completed parts with their original predecessors.')
  }
  return Result.succeed(partition)
}
