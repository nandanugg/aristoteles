import { DirectionVersion as DirectionVersionSchema } from './direction.ts'
import type { Project } from './records.ts'
import { ReviewCriterion, criterionContent } from './review.ts'
import { taskReviewCriteria, type Task, type TaskOutcome } from './task.ts'
import { ProposalKey as ProposalKeyValue, type Of } from './values.ts'

type DirectionVersion = Of<typeof DirectionVersionSchema>
type ProposalKey = Of<typeof ProposalKeyValue>

export type GuidanceDiff = Readonly<{
  changed: readonly ReviewCriterion[]
  removed: readonly ReviewCriterion[]
  unaffected: readonly ReviewCriterion[]
}>

const successors = (project: Project, version: DirectionVersion, excluded?: ProposalKey) =>
  [...project.proposals.values()].filter(({ key, phase, basis }) =>
    key !== excluded && phase._tag === 'Accepted' && phase.version.value._tag === 'Direction' &&
    basis._tag === 'Version' && basis.version.acceptedIn === version.acceptedIn)

type VersionLike = {
  readonly number: DirectionVersion['number']
  readonly acceptedIn: DirectionVersion['acceptedIn']
  readonly value: { readonly _tag: 'Direction' | 'Staffing' | 'Responsibility' | 'Role' | 'Contract' | 'Settings' }
}

const asDirection = (version: VersionLike): DirectionVersion | undefined => version.value._tag === 'Direction'
  ? { number: version.number, acceptedIn: version.acceptedIn, value: version.value as DirectionVersion['value'] } : undefined

// Follow the accepted direction lineage forward from the pinned version.
export const latestDirection = (
  project: Project, version: DirectionVersion, excluded?: ProposalKey,
): DirectionVersion => {
  let current = version
  for (let step = 0; step <= project.proposals.size; step++) {
    const [next] = successors(project, current, excluded)
    if (next?.phase._tag !== 'Accepted') return current
    const direction = asDirection(next.phase.version)
    if (!direction) return current
    current = direction
  }
  return current
}

// A pinned version is in the accepted version's lineage when following accepted
// successors from it reaches that proposal's basis.
export type Lineage = 'Inside' | 'Outside'

export const directionInLineage = (
  project: Project, pinned: DirectionVersion, targetAcceptedIn: Of<typeof DirectionVersionSchema>['acceptedIn'],
  excluded?: ProposalKey,
): Lineage => {
  if (pinned.acceptedIn === targetAcceptedIn) return 'Inside'
  let current = pinned
  for (let step = 0; step <= project.proposals.size; step++) {
    const [next] = successors(project, current, excluded)
    if (next?.phase._tag !== 'Accepted') return 'Outside'
    const direction = asDirection(next.phase.version)
    if (!direction) return 'Outside'
    current = direction
    if (current.acceptedIn === targetAcceptedIn) return 'Inside'
  }
  return 'Outside'
}

// Full schema equivalence as a multiset: an ordinal move is not a change and equal
// duplicates match one-to-one.
export const criterionMultiset = (before: readonly ReviewCriterion[], after: readonly ReviewCriterion[]): GuidanceDiff => {
  const remaining = [...before]
  const unaffected: ReviewCriterion[] = []
  const changed: ReviewCriterion[] = []
  for (const item of after) {
    const index = remaining.findIndex((candidate) => JSON.stringify(criterionContent(candidate)) === JSON.stringify(criterionContent(item)))
    if (index < 0) changed.push(item)
    else {
      remaining.splice(index, 1)
      unaffected.push(item)
    }
  }
  return { changed, removed: remaining, unaffected }
}

const withDirection = (task: Task, direction: DirectionVersion): Task => ({ ...task, direction })

// Compare the task's own review tier under its pinned value and a newer accepted value.
// Contract criteria come from pinned part results and are identical on both sides.
export const guidanceDiff = (
  project: Project, task: Task, before: DirectionVersion, after: DirectionVersion,
): GuidanceDiff => criterionMultiset(
  taskReviewCriteria(project, withDirection(task, before)),
  taskReviewCriteria(project, withDirection(task, after)),
)

export const criterionOfOutcome = (outcome: TaskOutcome): ReviewCriterion =>
  'rule' in outcome ? outcome.rule : outcome.criterion

// Keep the prior outcomes whose criterion survives the new basis, preserving multiplicity.
export const outcomesFor = (
  outcomes: readonly TaskOutcome[], criteria: readonly ReviewCriterion[],
): readonly TaskOutcome[] => {
  const remaining = [...criteria]
  const kept: TaskOutcome[] = []
  for (const outcome of outcomes) {
    const criterion = criterionOfOutcome(outcome)
    const index = remaining.findIndex((candidate) => JSON.stringify(criterionContent(candidate)) === JSON.stringify(criterionContent(criterion)))
    if (index < 0) continue
    remaining.splice(index, 1)
    kept.push(outcome)
  }
  return kept
}

const isCommandCriterion = (criterion: ReviewCriterion): criterion is Extract<ReviewCriterion, { _tag: 'Rule' }> =>
  criterion._tag === 'Rule' && criterion.verification._tag === 'Command'

const isPromptCriterion = (criterion: ReviewCriterion): boolean => !isCommandCriterion(criterion)

export const promptOutcomes = (outcomes: readonly TaskOutcome[]): readonly TaskOutcome[] =>
  outcomes.filter((outcome) => isPromptCriterion(criterionOfOutcome(outcome)))

// The prompt criteria the fresh child must still judge, with multiplicity.
export const promptCriteriaIn = (
  criteria: readonly ReviewCriterion[], criteriaSubset: readonly ReviewCriterion[],
): readonly ReviewCriterion[] => {
  const remaining = [...criteriaSubset]
  const found: ReviewCriterion[] = []
  for (const criterion of criteria) {
    if (!isPromptCriterion(criterion)) continue
    const index = remaining.findIndex((candidate) => JSON.stringify(criterionContent(candidate)) === JSON.stringify(criterionContent(criterion)))
    if (index < 0) continue
    remaining.splice(index, 1)
    found.push(criterion)
  }
  return found
}
