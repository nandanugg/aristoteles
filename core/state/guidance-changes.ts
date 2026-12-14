import {
  Direction, DirectionVersion, acceptedContract, criterionMultiset, directionArtifactDiff, directionInLineage,
  guidanceDiff, latestDirection, outcomesFor, ProposalKey, parentOf, taskCriteria, taskDepth,
  taskMembership,
  type AcceptedContract, type CompletedResult, type Of, type Project, type RecheckBasis, type ReviewCriterion,
  type Task, type TaskOutcome, type Artifact, type Version, type Name, type ProposalValue,
} from '../schema/project.ts'

type DirectionValue = Of<typeof DirectionVersion>
type Proposal = Of<typeof ProposalKey>

export type RecheckPlan = Readonly<{ direction: DirectionValue; basis: RecheckBasis }>

// A command observation is a receipt of its moment, so a recheck re-observes it instead of
// carrying it as an unaffected outcome. A file quote keeps the image its result pinned.
const reusedOutcomes = (outcomes: readonly TaskOutcome[]): readonly TaskOutcome[] =>
  outcomes.filter(({ evidence }) => evidence.observed._tag !== 'CommandOutput')

// The one comparison every recheck kind makes: the outcomes this review can carry prove the
// criteria they name; every other current criterion is checked again, including an unchanged
// one whose former outcome was a receipt that cannot be carried. The rest are gone. A command
// rule the guidance did not change is re-observed by the capture, so it is not put on the
// reviewer's list.
const isPromptCriterion = (criterion: ReviewCriterion): boolean =>
  criterion._tag !== 'Rule' || criterion.verification._tag !== 'Command'
// A task's work depends on the artifacts it names. An artifact a newer direction removed (or
// rewrote) makes that work as affected as a changed criterion.
const removedArtifactUsed = (
  task: Task, before: DirectionValue, after: DirectionValue,
): boolean => {
  const named = task.artifact
  if (named._tag !== 'Named') return false
  const removed = directionArtifactDiff(before.value.artifacts, after.value.artifacts).removed
  return removed.some((artifact) => artifact.name === named.name)
}
const checkList = (
  outcomes: readonly TaskOutcome[], current: readonly ReviewCriterion[],
  declaredArtifacts: readonly Artifact[],
  droppedArtifacts: readonly Artifact[] = [],
) => {
  // Evidence citing an artifact no longer declared (or modified) proves nothing under the new direction.
  const kept = reusedOutcomes(outcomesFor(outcomes, current)).filter(({ evidence }) => {
    const { source } = evidence
    return source._tag !== 'Artifact' ||
      (declaredArtifacts.some(({ name }) => name === source.name) &&
        !droppedArtifacts.some(({ name }) => name === source.name))
  })
  const actual = criterionMultiset(outcomes.map((outcome) => outcome.criterion), current)
  const required = criterionMultiset(kept.map((outcome) => outcome.criterion), current).changed
  return {
    kept,
    changed: required.filter((criterion) => isPromptCriterion(criterion) ||
      actual.changed.some((item) => JSON.stringify(item) === JSON.stringify(criterion))),
    removed: actual.removed,
  }
}

export const completedResultOf = (task: Task): CompletedResult | undefined =>
  task.phase._tag === 'Done'
    ? { result: task.phase.result, outcomes: task.phase.outcomes, accepted: task.phase.accepted, doneIn: task.changedIn }
    : undefined

// The criteria the current guidance and contract ask for. A parent carries its accepted
// contract’s promises; a part under a contract parent carries that same current contract,
// never the contract it executed under. An acceptance still in review passes its own value.
const applicableCriteria = (
  project: Project, task: Task, direction: DirectionValue, contract?: Pick<AcceptedContract, 'number' | 'value'>,
) => {
  // The open basis's own to-check list is the thing being replaced, never an input.
  const criteria = taskCriteria(project, { ...task, direction })
  if (task.work._tag === 'Parent') return criteria
  const parent = parentOf(project, task.key)
  const accepted = contract ?? (parent ? acceptedContract(project, parent.key) : undefined)
  return accepted ? [...criteria, ...accepted.value.promises.map((text) => ({
    _tag: 'Contract' as const, text,
  }))] : criteria
}

// One mechanism for every recheck kind: compare the current criteria with the criteria the
// Done outcomes can carry. The unchanged outcomes stay derived from the old Done outcomes and
// the current criteria. Nothing is compared by position, so duplicates count by multiplicity.
export const recheckPlan = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  task: Task, completed: CompletedResult,
): RecheckPlan | undefined => {
  const latest = latestDirection(project, guidance, task.direction)
  const current = applicableCriteria(project, task, latest)
  const dropped = directionArtifactDiff(task.direction.value.artifacts, latest.value.artifacts).removed
  const diff = checkList(completed.outcomes, current, latest.value.artifacts, dropped)
  if (diff.changed.length === 0 && diff.removed.length === 0 && !removedArtifactUsed(task, task.direction, latest)) {
    return undefined
  }
  return {
    direction: latest,
    basis: {
      _tag: 'Recheck', outcomes: [...completed.outcomes], doneIn: completed.doneIn, direction: latest,
      changed: [...diff.changed], removed: [...diff.removed],
    },
  }
}

const sameCriteria = (left: readonly unknown[], right: readonly unknown[]) =>
  left.length === right.length &&
  left.map((criterion) => JSON.stringify(criterion)).sort().join('\u0000') ===
    right.map((criterion) => JSON.stringify(criterion)).sort().join('\u0000')

// What an acceptance changes: the reviewed direction value, or the accepted contract.
export type Acceptance =
  | Readonly<{ _tag: 'Direction'; readonly direction: Of<typeof Direction> }>
  | Readonly<{ _tag: 'Contract'; readonly contract: Pick<AcceptedContract, 'number' | 'value'> }>

// A newer acceptance replaces an open recheck's basis. Outcomes the new basis drops do not
// carry over, and an acceptance that changes nothing applicable leaves the old basis alone.
export const supersedePlan = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  task: Task, old: RecheckBasis, accepted?: Acceptance,
): RecheckPlan | undefined => {
  const latest = accepted?._tag === 'Direction'
    ? { ...latestDirection(project, guidance, task.direction), value: accepted.direction }
    : latestDirection(project, guidance, task.direction)
  // The criteria come from the accepted guidance and contract only, so a contract-only
  // acceptance supersedes too, and an acceptance that changes nothing applicable does not.
  const current = applicableCriteria(project, task, latest, accepted?._tag === 'Contract' ? accepted.contract : undefined)
  const dropped = directionArtifactDiff(old.direction.value.artifacts, latest.value.artifacts).removed
  const diff = checkList(old.outcomes, current, latest.value.artifacts, dropped)
  // The open basis already names this exact comparison: no newer acceptance changed it.
  if (!removedArtifactUsed(task, task.direction, latest) &&
      sameCriteria(diff.changed, old.changed) && sameCriteria(diff.removed, old.removed)) return undefined
  return {
    direction: latest,
    basis: {
      ...old, direction: latest,
      changed: [...diff.changed], removed: [...diff.removed],
    },
  }
}

const sameAccepted = (left: DirectionValue, right: DirectionValue) => left.number === right.number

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
  project: Project, accepted: Proposal | undefined, version: DirectionValue, basis: Version,
): readonly Task[] => {
  const direct = [...project.tasks.values()].filter((task) =>
    taskMembership(project, task) === 'Current' && task.phase._tag === 'Done' &&
    directionInLineage(project, task.direction, basis, accepted) === 'Inside' &&
    (() => {
      const diff = guidanceDiff(project, task, task.direction, version)
      return diff.changed.length > 0 || diff.removed.length > 0 || diff.rewritten.length > 0 ||
        removedArtifactUsed(task, task.direction, version)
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
// tier changed. It gets an ordinary full review because its completed result changed too.
export const latestApplicable = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, task: Task,
): DirectionValue | undefined => {
  const latest = latestDirection(project, guidance, task.direction)
  if (latest.number === task.direction.number) return undefined
  const diff = guidanceDiff(project, task, task.direction, latest)
  return diff.changed.length === 0 && diff.removed.length === 0 && diff.rewritten.length === 0 &&
    !removedArtifactUsed(task, task.direction, latest) ? undefined : latest
}

// A direct current part left Done for a recheck, so a parent's completed result that collected
// it can no longer be reviewed as the current whole.
export type Collection = 'Stale' | 'Current'

export const staleCollection = (project: Project, task: Task): Collection => {
  if (task.work._tag !== 'Parent') return 'Current'
  return task.work.partition.parts.some(({ task: key }) => {
    const part = project.tasks.get(key)
    return !part || (part.phase._tag !== 'Done' && part.phase._tag !== 'Dropped')
  }) ? 'Stale' : 'Current'
}

// A recheck task is on a superseded basis when its pinned version reaches a newer accepted value.
export const supersededRecheck = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, task: Task,
): RecheckBasis | undefined => {
  const phase = task.phase
  if (phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') return undefined
  if (phase.basis._tag !== 'Recheck') return undefined
  const latest = latestDirection(project, guidance, phase.basis.direction)
  if (sameAccepted(latest, phase.basis.direction)) return undefined
  const diff = guidanceDiff(project, task, phase.basis.direction, latest)
  return diff.changed.length === 0 && diff.removed.length === 0 && diff.rewritten.length === 0 &&
    !removedArtifactUsed(task, phase.basis.direction, latest) ? undefined : phase.basis
}

export const recheckPhaseOf = (task: Task): RecheckBasis | undefined =>
  (task.phase._tag === 'ReadyToReview' || task.phase._tag === 'Reviewing') && task.phase.basis._tag === 'Recheck'
    ? task.phase.basis : undefined

// The old Done outcomes the next review can still carry: those matching the current criteria
// with reusable evidence, derived from the recheck's stored outcomes and the current basis.
export const recheckUnaffected = (
  project: Project, task: Task, basis: RecheckBasis,
): readonly TaskOutcome[] => {
  const current = applicableCriteria(project, task, task.direction)
  return checkList(basis.outcomes, current, task.direction.value.artifacts).kept
}
