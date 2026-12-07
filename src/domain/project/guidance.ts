import { DirectionVersion as DirectionVersionSchema, type Artifact } from './direction.ts'
import { acceptedVersion, type Proposal, type ProposalValue } from './proposal.ts'
import type { Project } from './records.ts'
import type { ReviewCriterion } from './review.ts'
import { taskReviewCriteria, type Task, type TaskOutcome } from './task.ts'
import type { Version } from './version.ts'
import { ProposalKey as ProposalKeyValue, type Of } from './values.ts'

type DirectionVersion = Of<typeof DirectionVersionSchema>
type ProposalKey = Of<typeof ProposalKeyValue>

export type GuidanceDiff = Readonly<{
  changed: readonly ReviewCriterion[]
  removed: readonly ReviewCriterion[]
  unaffected: readonly ReviewCriterion[]
}>

const successors = (project: Project, version: DirectionVersion, excluded?: ProposalKey) =>
  [...project.proposals.values()].filter(({ key, phase, basis, subject }) =>
    key !== excluded && phase._tag === 'Accepted' && subject.value._tag === 'Direction' &&
    basis._tag === 'Version' && basis.version.acceptedIn === version.acceptedIn)

const asDirection = (version: Version<ProposalValue>): DirectionVersion | undefined => {
  const { value } = version
  return value._tag === 'Direction'
    ? { number: version.number, acceptedIn: version.acceptedIn, value } : undefined
}

// Follow the accepted direction lineage forward from the pinned version.
export const latestDirection = (
  project: Project, version: DirectionVersion, excluded?: ProposalKey,
): DirectionVersion => {
  let current = version
  for (let step = 0; step <= project.proposals.size; step++) {
    const [next] = successors(project, current, excluded)
    if (next?.phase._tag !== 'Accepted') return current
    const version = acceptedVersion(next)
    const direction = version && asDirection(version)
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
    const version = acceptedVersion(next)
    const direction = version && asDirection(version)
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
    const index = remaining.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(item))
    if (index < 0) changed.push(item)
    else {
      remaining.splice(index, 1)
      unaffected.push(item)
    }
  }
  return { changed, removed: remaining, unaffected }
}

// A direction's artifacts are compared by full value as a multiset: an artifact whose access,
// count or summary changed is a removal of the old and an addition of the new, and equal
// duplicates match one-to-one.
export type ArtifactDiff = Readonly<{
  added: readonly Artifact[]
  removed: readonly Artifact[]
  unchanged: readonly Artifact[]
}>

export const directionArtifactDiff = (before: readonly Artifact[], after: readonly Artifact[]): ArtifactDiff => {
  const remaining = [...before]
  const unchanged: Artifact[] = []
  const added: Artifact[] = []
  for (const artifact of after) {
    const index = remaining.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(artifact))
    if (index < 0) added.push(artifact)
    else {
      remaining.splice(index, 1)
      unchanged.push(artifact)
    }
  }
  return { added, removed: remaining, unchanged }
}

// What a direction proposal changes about its artifact set: the basis version's artifacts
// against the value it proposes. Any other proposal changes no artifacts.
export const proposalArtifactDiff = (proposal: Proposal): ArtifactDiff => {
  if (proposal.subject.value._tag !== 'Direction') return { added: [], removed: [], unchanged: [] }
  const before = proposal.basis._tag === 'Version' && proposal.basis.version.value._tag === 'Direction'
    ? proposal.basis.version.value.artifacts : []
  return directionArtifactDiff(before, proposal.subject.value.artifacts)
}

// Artifact names a direction proposal adds beyond what the active/started project already approves.
// One source for both requiredFollowing's Project.apply companion and project-activation's apply.
export const newApprovedArtifacts = (project: Project, proposal: Proposal): readonly Artifact['name'][] => {
  if (proposal.subject.value._tag !== 'Direction') return []
  const { phase } = project
  if (phase._tag !== 'Active' && phase._tag !== 'Started') return []
  return proposalArtifactDiff(proposal).added
    .map(({ name }) => name)
    .filter((name) => !phase.artifacts.includes(name))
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

// Keep the prior outcomes whose criterion survives the new basis, preserving multiplicity.
export const outcomesFor = (
  outcomes: readonly TaskOutcome[], criteria: readonly ReviewCriterion[],
): readonly TaskOutcome[] => {
  const remaining = [...criteria]
  const kept: TaskOutcome[] = []
  for (const outcome of outcomes) {
    const criterion = outcome.criterion
    const index = remaining.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(criterion))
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
  outcomes.filter((outcome) => isPromptCriterion(outcome.criterion))

// The prompt criteria the fresh child must still judge, with multiplicity.
export const promptCriteriaIn = (
  criteria: readonly ReviewCriterion[], criteriaSubset: readonly ReviewCriterion[],
): readonly ReviewCriterion[] => {
  const remaining = [...criteriaSubset]
  const found: ReviewCriterion[] = []
  for (const criterion of criteria) {
    if (!isPromptCriterion(criterion)) continue
    const index = remaining.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(criterion))
    if (index < 0) continue
    remaining.splice(index, 1)
    found.push(criterion)
  }
  return found
}
