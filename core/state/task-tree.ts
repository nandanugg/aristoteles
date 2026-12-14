import { Result, Schema } from 'effect'
import {
  DirectionVersion, Fact, Part, partOf, Rationale, actorFor, childFacts, factValueWords, versionKey,
  liveSession, parentOf, refuse, responsibilityOf, roleOf, sameActor, staffOf, staffingVersion,
  senderOf, taskBasisRun, taskDepth, taskMembership, type Of, type PartDraft, type PartitionDraft, type Project,
  type ReadPosition, type Refusal, type StoredActor, type Task, type TaskEvent,
  projectPicks } from '../schema/project.ts'

const equalFacts = Schema.toEquivalence(Schema.Array(Fact))
const invalid = (why: string) => Result.fail(refuse('InvalidInput', Rationale.make(why)))
const stale = () => Result.fail(refuse('Stale', Rationale.make('Read the current task partition and its parts again.')))

// Run-control facts describe the run itself, never the item it names.
const RUN_CONTROL_FACTS: ReadonlySet<string> = new Set(['basis', 'budget', 'concurrency', 'mode'])
const factIdentity = (facts: readonly Of<typeof Fact>[], keep: (name: string) => boolean): Of<typeof Rationale> =>
  Rationale.make(JSON.stringify(facts.filter(({ name }) => keep(String(name)))
    .map(({ name, value }) => [String(name), factValueWords(value)] as [string, string])
    .sort((left, right) => left[0] < right[0] ? -1 : left[0] > right[0] ? 1
      : left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0)))
// The facts that identify an item: everything the app's diff compares, without the run's own
// controls. A changed item keeps this identity; its recorded state is what changed.
export const itemIdentityFacts = (facts: readonly Of<typeof Fact>[]): Of<typeof Rationale> =>
  factIdentity(facts, (name) => !RUN_CONTROL_FACTS.has(name))

export const acceptedDirection = (project: Project, direction: Of<typeof DirectionVersion>) => {
  const pick = projectPicks(project).get(versionKey({ kind: 'Direction', name: direction.value.name }))
  return pick?.number === direction.number ? direction : undefined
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
  name: part.name, summary: part.summary, brief: part.brief, stage: part.stage,
  direction: parent.direction, facts: childFacts(parent, part),
})

const equalPart = Schema.toEquivalence(Part)

// The stored part is the draft's own task, order, why and facts; the child owns its name, summary,
// brief and stage, so a correction to the child never disagrees with the parent's partition.
const samePart = (stored: Part, draft: PartDraft): boolean => equalPart(stored, partOf(draft))

const replaceable = (task: Task) => task.phase._tag === 'Dropped' ||
  task.phase._tag === 'Sent' ||
  (task.phase._tag === 'Raised' && task.phase.retained._tag === 'NoResult')

export type CheckedPartition = Readonly<{
  partition: { readonly why: Of<typeof Rationale>; readonly reviewFit: Of<typeof Rationale>; readonly parts: readonly PartDraft[] }
  carried: readonly Task['key'][]
}>

// The stored partition names only the changed items. Carried items live in `previous` and
// their own Done results, never in the parent's part list. An empty change set stores no part.
export const changedPartition = (checked: CheckedPartition): CheckedPartition['partition'] =>
  ({ ...checked.partition, parts: checked.partition.parts.filter((part) => !checked.carried.includes(part.task)) })

export const validatePartition = (
  project: Project, task: Task, partition: PartitionDraft, read: Of<typeof ReadPosition>,
  move: Extract<TaskEvent, { move: 'open' | 'split' | 'redistribute' | 'joinParts' }>['move'],
): Result.Result<CheckedPartition, Refusal> => {
  const depth = taskDepth(project, task)
  if (depth === 4 || depth === 'Invalid') return invalid('A task tree has at most four levels.')
  // A run names its previous run in its basis fact. Without it a carried item has no source,
  // and a replaced or unfinished basis is never a current run.
  const basis = taskBasisRun(project, task)
  if (basis._tag === 'Unavailable')
    return Result.fail(refuse('InvalidInput', Rationale.make(
      basis.why + ' Send this run against a current Done basis run.')))
  const run = basis._tag === 'Present' ? basis : undefined
  const prior = project.tasks.get(task.key)?.work
  const old = prior?._tag === 'Parent' ? prior.partition.parts : []
  const oldKeys = new Set(old.map(({ task }) => task))
  // A root task with no basis fact can still name an existing item key in its partition; that
  // key has no source to carry from without a basis run.
  if (!run && parentOf(project, task.key) === undefined &&
      partition.parts.some((part) => part.task !== task.key && !oldKeys.has(part.task) && project.tasks.has(part.task)))
    return Result.fail(refuse('InvalidInput', Rationale.make(
      'A carried item needs a basis run. Send this run with the basis fact.')))
  if (move === 'joinParts' && partition.parts.length >= old.length)
    return invalid('Join adjacent parts into fewer parts.')
  if (move === 'redistribute' && partition.parts.length !== old.length)
    return invalid('Redistribute the same number of parts.')
  if (old.length === partition.parts.length && old.every((part, index) => samePart(part, partition.parts[index]!)))
    return invalid('Change the current partition.')
  // One entry per item: the change set names each item once, whether it changed or not.
  // The same item may not be both carried and fresh: that is not one item with one state.
  if (run) {
    const items = new Map<string, 'Carried' | 'Fresh'>()
    for (const part of partition.parts) {
      const identity = String(itemIdentityFacts(childFacts(task, part)))
      const isCarried = !oldKeys.has(part.task) && run.parts.has(part.task)
      const seen = items.get(identity)
      if (seen !== undefined) {
        if (seen !== (isCarried ? 'Carried' : 'Fresh'))
          return invalid('An item cannot be both carried and changed in the same run.')
        return invalid('Give each item once with its own facts. A duplicate item is not a change set.')
      }
      items.set(identity, isCarried ? 'Carried' : 'Fresh')
    }
  }
  const earlier = new Set<Task['key']>()
  const carried: Task['key'][] = []
  for (const part of partition.parts) {
    if (part.task === task.key || earlier.has(part.task))
      return invalid('Give each part a distinct task key.')
    const stage = task.direction.value.stages.find(({ name }) => name === part.stage)
    if (!stage) return invalid('Name a stage of the task’s direction.')
    const completions = task.direction.value.relations.filter(({ kind, from }) =>
      kind === 'Completion' && from === stage.name)
    const completion = completions[0]
    const reviewedStage = completion && task.direction.value.stages.find(({ name }) => name === completion.to)
    if (completions.length !== 1 || !reviewedStage)
      return invalid('The part’s stage needs one outgoing Completion relation to a stage of its direction.')
    const role = roleOf(project, stage.role)
    const responsibility = role && responsibilityOf(project, role.key)
    if (!role || !responsibility || responsibility.acceptedIn > read) return stale()
    if (!staffOf(project, stage.role))
      return invalid('A staffing plan must cover the task’s roles before work is sent.')
    const reviewer = roleOf(project, reviewedStage.role)
    const reviewerResponsibility = reviewer && responsibilityOf(project, reviewer.key)
    if (!reviewer || !reviewerResponsibility || reviewerResponsibility.acceptedIn > read) return stale()
    if (!staffOf(project, reviewedStage.role))
      return invalid('A staffing plan must cover the task’s roles before work is sent.')
    // An unchanged item keeps the basis run's own item key. No task is opened for it; the key
    // is recorded in `previous` so the parent review resolves its Done result from the basis.
    // A changed item has the same identifying facts as its basis item; its state is what changed.
    const basisPart = run && !oldKeys.has(part.task) ? run.parts.get(part.task) : undefined
    if (basisPart) {
      if (itemIdentityFacts(childFacts(task, part)) !== itemIdentityFacts(basisPart.facts))
        return invalid('A carried basis item keeps its facts. Give changed work a fresh key.')
      if (basisPart.phase._tag !== 'Done' || taskMembership(project, basisPart) !== 'Current')
        return Result.fail(refuse('InvalidInput', Rationale.make(
          'A carried item needs its basis result Done and current. Give the item fresh work if it changed.')))
      if (basisPart.changedIn > read) return stale()
      carried.push(part.task)
      earlier.add(part.task)
      continue
    }
    if (part.order._tag === 'Serial') {
      const { after } = part.order
      if (new Set(after).size !== after.length || after.some((key) => !earlier.has(key)))
        return invalid('Serial order must name earlier distinct parts.')
    }
    earlier.add(part.task)
    const recorded = project.tasks.get(part.task)
    if (recorded) {
      const previous = old.find(({ task }) => task === part.task)
      if (!previous || !samePart(previous, part) || recorded.phase._tag === 'Dropped' ||
          !equalFacts(recorded.facts, childFacts(task, part)))
        return invalid('Use a fresh key for a changed part or for work replacing a dropped task.')
      // A child's name, summary, brief and stage belong to the child; the partition only places it.
      if (recorded.name !== part.name || JSON.stringify(recorded.summary) !== JSON.stringify(part.summary) ||
          recorded.brief !== part.brief || recorded.stage !== part.stage)
        return invalid('Correct an existing child through its own back; the partition only places it.')
      if (recorded.changedIn > read) return stale()
      continue
    }
  }
  // An empty change set carries every item; only open and split may finish with no fresh part.
  if (carried.length === partition.parts.length && move !== 'open' && move !== 'split')
    return invalid('A run needs at least one changed part; carrying every item is not a change set.')
  for (const [index, part] of old.entries()) {
    const record = project.tasks.get(part.task)
    if (!record || record.changedIn > read) return stale()
    if (!replaceable(record) && old.slice(0, index + 1).some((prior, before) =>
      !partition.parts[before] || !samePart(prior, partition.parts[before]!)))
      return invalid('Keep active and completed parts with their original predecessors.')
  }
  return Result.succeed({ partition, carried })
}
