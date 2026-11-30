import {
  DirectionVersion, Name, acceptedContract, criterionMultiset, criterionOfOutcome, directionInLineage, guidanceDiff,
  latestDirection, outcomesFor, ProposalKey, parentOf, taskDepth, taskMembership, taskReviewCriteria,
  type CompletedResult, type Of, type Project, type RecheckBasis, type Task,
} from '../schema/project.ts'

type DirectionValue = Of<typeof DirectionVersion>
type Proposal = Of<typeof ProposalKey>

export type RecheckPlan = Readonly<{ direction: DirectionValue; basis: RecheckBasis }>

export const artifactOf = (task: Task): CompletedResult | undefined =>
  task.phase._tag === 'Done'
    ? { task: task.key, result: task.phase.result, outcomes: task.phase.outcomes, accepted: task.phase.accepted, doneIn: task.changedIn }
    : undefined

const planFrom = (
  project: Project, task: Task, artifact: CompletedResult, before: DirectionValue, after: DirectionValue,
): RecheckPlan | undefined => {
  const diff = guidanceDiff(project, task, before, after)
  if (diff.changed.length === 0 && diff.removed.length === 0) return undefined
  return {
    direction: after,
    basis: {
      _tag: 'Recheck', result: artifact, direction: after,
      changed: [...diff.changed], removed: [...diff.removed],
      unaffected: [...outcomesFor(artifact.outcomes, diff.unaffected)],
    },
  }
}

// A Done part pinned to an older accepted contract rechecks the promises that changed. Its own
// direction stays the same. Only promises the current version carries are review criteria; a
// withdrawn promise is removed, so a completed recheck validates the current contract alone.
const contractPlan = (project: Project, task: Task, artifact: CompletedResult): RecheckPlan | undefined => {
  const parent = parentOf(project, task.key)
  if (!parent || parent.work._tag !== 'Parent' || artifact.result._tag !== 'Attempt') return undefined
  const pinned = artifact.result.attempt.contract
  if (pinned._tag !== 'Present') return undefined
  const accepted = acceptedContract(project, parent.key)
  if (!accepted || accepted.acceptedIn === pinned.version.acceptedIn) return undefined
  const before = pinned.version.value.promises
  const after = accepted.value.promises
  const matched = new Set<number>()
  const changed = after.flatMap((text, index) => {
    const at = before.findIndex((candidate, position) => !matched.has(position) && candidate === text)
    if (at >= 0) {
      matched.add(at)
      return []
    }
    return [{ _tag: 'Contract' as const, name: Name.make('Contract ' + accepted.number + ' promise ' + (index + 1)), text }]
  })
  const removed = before.flatMap((text, index) => matched.has(index) ? [] :
    [{ _tag: 'Contract' as const, name: Name.make('Contract ' + pinned.version.number + ' promise ' + (index + 1)), text }])
  if (!changed.length && !removed.length) return undefined
  return {
    direction: task.direction,
    basis: {
      _tag: 'Recheck', result: artifact, direction: task.direction,
      changed, removed, unaffected: [...artifact.outcomes],
    },
  }
}

// The basis a Done artifact needs when its pinned guidance now reaches a newer accepted version.
export const recheckPlan = (project: Project, task: Task, artifact: CompletedResult): RecheckPlan | undefined => {
  const latest = latestDirection(project, task.direction)
  if (latest.acceptedIn !== task.direction.acceptedIn)
    return planFrom(project, task, artifact, task.direction, latest)
  return contractPlan(project, task, artifact)
}

// A newer acceptance replaces an open recheck's basis. Outcomes the new basis drops do not
// carry over, and an acceptance that changes nothing applicable leaves the old basis alone.
export const supersedePlan = (project: Project, task: Task, old: RecheckBasis): RecheckPlan | undefined => {
  const latest = latestDirection(project, task.direction)
  if (latest.acceptedIn === task.direction.acceptedIn) return undefined
  const current = taskReviewCriteria(project, { ...task, direction: latest })
  const original = old.result.outcomes.map(criterionOfOutcome)
  const diff = criterionMultiset(original, current)
  return {
    direction: latest,
    basis: {
      ...old, direction: latest,
      changed: [...diff.changed], removed: [...diff.removed],
      unaffected: [...outcomesFor(old.result.outcomes, current)],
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
