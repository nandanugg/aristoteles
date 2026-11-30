import {
  DirectionVersion, Name, acceptedContract, criterionContent, criterionMultiset, criterionOfOutcome, directionInLineage, guidanceDiff,
  latestDirection, outcomesFor, ProposalKey, parentOf, taskCriteria, taskDepth, taskMembership,
  type CompletedResult, type Of, type Project, type RecheckBasis, type ReviewCriterion, type Task, type TaskOutcome,
} from '../schema/project.ts'

type DirectionValue = Of<typeof DirectionVersion>
type Proposal = Of<typeof ProposalKey>

export type RecheckPlan = Readonly<{ direction: DirectionValue; basis: RecheckBasis }>

// A command observation is a receipt of its moment, so a recheck re-observes it instead of
// carrying it as an unaffected outcome. A file quote keeps the image its result pinned.
const reusedOutcomes = (outcomes: readonly TaskOutcome[]): readonly TaskOutcome[] =>
  outcomes.filter(({ evidence }) => evidence._tag !== 'CommandOutput')

export const artifactOf = (task: Task): CompletedResult | undefined =>
  task.phase._tag === 'Done'
    ? { task: task.key, result: task.phase.result, outcomes: task.phase.outcomes, accepted: task.phase.accepted, doneIn: task.changedIn }
    : undefined

// The criteria the current guidance and contract ask for. A parent carries its accepted
// contract’s promises; a part under a contract parent carries that same current contract,
// never the contract it executed under.
const applicableCriteria = (project: Project, task: Task, direction: DirectionValue) => {
  // The open basis's own to-check list is the thing being replaced, never an input.
  const criteria = taskCriteria(project, { ...task, direction })
  if (task.work._tag === 'Parent') return criteria
  const parent = parentOf(project, task.key)
  const accepted = parent ? acceptedContract(project, parent.key) : undefined
  return accepted ? [...criteria, ...accepted.value.promises.map((promise, index) => ({
    _tag: 'Contract' as const,
    name: Name.make('Contract ' + accepted.number + ' promise ' + (index + 1)),
    text: promise,
  }))] : criteria
}

// One mechanism for every recheck kind: compare the current criteria with the criteria the
// Done outcomes name. The three lists are computed once, here; the reviewer only checks the
// changed and new ones. Nothing is compared by position, so duplicates count by multiplicity.
export const recheckPlan = (project: Project, task: Task, artifact: CompletedResult): RecheckPlan | undefined => {
  const latest = latestDirection(project, task.direction)
  const current = applicableCriteria(project, task, latest)
  const diff = criterionMultiset(artifact.outcomes.map(criterionOfOutcome), current)
  if (diff.changed.length === 0 && diff.removed.length === 0) return undefined
  return {
    direction: latest,
    basis: {
      _tag: 'Recheck', result: artifact, direction: latest,
      changed: [...diff.changed], removed: [...diff.removed],
      unaffected: [...reusedOutcomes(outcomesFor(artifact.outcomes, current))],
    },
  }
}

const sameCriteria = (left: readonly unknown[], right: readonly unknown[]) =>
  left.length === right.length &&
  left.map((criterion) => JSON.stringify(criterionContent(criterion as ReviewCriterion))).sort().join('\u0000') ===
    right.map((criterion) => JSON.stringify(criterionContent(criterion as ReviewCriterion))).sort().join('\u0000')

// A newer acceptance replaces an open recheck's basis. Outcomes the new basis drops do not
// carry over, and an acceptance that changes nothing applicable leaves the old basis alone.
export const supersedePlan = (project: Project, task: Task, old: RecheckBasis): RecheckPlan | undefined => {
  const latest = latestDirection(project, task.direction)
  // The criteria come from the accepted guidance and contract only, so a contract-only
  // acceptance supersedes too, and an acceptance that changes nothing applicable does not.
  const current = applicableCriteria(project, task, latest)
  const original = old.result.outcomes.map(criterionOfOutcome)
  const diff = criterionMultiset(original, current)
  // The open basis already names this exact comparison: no newer acceptance changed it.
  if (sameCriteria(diff.changed, old.changed) && sameCriteria(diff.removed, old.removed)) return undefined
  return {
    direction: latest,
    basis: {
      ...old, direction: latest,
      changed: [...diff.changed], removed: [...diff.removed],
      unaffected: [...reusedOutcomes(outcomesFor(old.result.outcomes, current))],
    },
  }
}

const sameAccepted = (left: DirectionValue, right: DirectionValue) => left.acceptedIn === right.acceptedIn

const uniqueByKey = (tasks: readonly Task[]) =>
  tasks.filter((task, index) => tasks.findIndex((other) => other.key === task.key) === index)

const depthOf = (project: Project, task: Task): number => {
  const depth = taskDepth(project, task)
  return depth === 'Invalid' ? 5 : depth
}

// Every current Done task whose pinned guidance reaches the accepted proposal's basis and
// whose own tier gained, lost or rewrote a criterion. Done ancestors whose collected result
// holds one of them are stale too.
export const affectedDone = (
  project: Project, accepted: Proposal, version: DirectionValue, basisAcceptedIn: DirectionValue['acceptedIn'],
): readonly Task[] => {
  const direct = [...project.tasks.values()].filter((task) =>
    taskMembership(project, task) === 'Current' && task.phase._tag === 'Done' &&
    directionInLineage(project, task.direction, basisAcceptedIn, accepted) === 'Inside' &&
    (() => {
      const diff = guidanceDiff(project, task, task.direction, version)
      return diff.changed.length > 0 || diff.removed.length > 0
    })())
  const all = [...direct]
  for (const task of direct) {
    let parent = parentOf(project, task.key)
    while (parent && parent.phase._tag === 'Done') {
      all.push(parent)
      parent = parentOf(project, parent.key)
    }
  }
  return uniqueByKey(all).sort((left, right) =>
    depthOf(project, right) - depthOf(project, left) || String(left.key).localeCompare(String(right.key)))
}

// A task still producing its result adopts the latest accepted guidance when its own
// tier changed. It gets an ordinary full review because its artifact changed too.
export const latestApplicable = (project: Project, task: Task): DirectionValue | undefined => {
  const latest = latestDirection(project, task.direction)
  if (latest.acceptedIn === task.direction.acceptedIn) return undefined
  const diff = guidanceDiff(project, task, task.direction, latest)
  return diff.changed.length === 0 && diff.removed.length === 0 ? undefined : latest
}

// A direct current part left Done for a recheck, so a parent artifact that collected it can
// no longer be reviewed as the current whole.
export type Collection = 'Stale' | 'Current'

export const staleCollection = (project: Project, task: Task): Collection => {
  if (task.work._tag !== 'Parent') return 'Current'
  return task.work.partition.parts.some(({ task: key }) => {
    const part = project.tasks.get(key)
    return !part || (part.phase._tag !== 'Done' && part.phase._tag !== 'Dropped')
  }) ? 'Stale' : 'Current'
}

// A recheck task is on a superseded basis when its pinned version reaches a newer accepted value.
export const supersededRecheck = (project: Project, task: Task): RecheckBasis | undefined => {
  const phase = task.phase
  if (phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') return undefined
  if (phase.basis._tag !== 'Recheck') return undefined
  const latest = latestDirection(project, phase.basis.direction)
  if (sameAccepted(latest, phase.basis.direction)) return undefined
  const diff = guidanceDiff(project, task, phase.basis.direction, latest)
  return diff.changed.length === 0 && diff.removed.length === 0 ? undefined : phase.basis
}

export const recheckPhaseOf = (task: Task): RecheckBasis | undefined =>
  (task.phase._tag === 'ReadyToReview' || task.phase._tag === 'Reviewing') && task.phase.basis._tag === 'Recheck'
    ? task.phase.basis : undefined
