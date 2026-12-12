import { Schema } from 'effect'
import { DirectionVersion as DirectionVersionSchema, type Artifact } from './direction.ts'
import { proposalItem, proposalVersion, type Proposal, type ProposalValue } from './proposal.ts'
import { projectGuidance, projectPicks } from './project-maps.ts'
import type { Project } from './records.ts'
import type { ReviewCriterion } from './review.ts'
import { taskReviewCriteria, taskStandards, type Task, type TaskOutcome } from './task.ts'
import { Version, versionKey } from './version.ts'
import { ProposalKey as ProposalKeyValue, type Of } from './values.ts'

type DirectionVersion = Of<typeof DirectionVersionSchema>
type ProposalKey = Of<typeof ProposalKeyValue>

// A criterion that changed in place: the same standard position, reworded. The changed and
// removed lists still carry both sides for the engine's recheck; a view shows this pair once.
export type RewrittenCriterion = Readonly<{ was: ReviewCriterion; now: ReviewCriterion }>

// The value a reference names: the shared snapshot first, then a proposal this journal
// accepted before the store row is read.
export const guidanceValue = (project: Project, version: Version): ProposalValue | undefined => {
  // A journal acceptance carries the exact version it accepted; the snapshot's value is
  // whichever version is latest, so the journal wins for an older reference.
  for (const proposal of project.proposals.values()) {
    const ref = proposalVersion(proposal)
    if (ref && Schema.toEquivalence(Version)(ref, version)) return proposal.subject.value
  }
  return projectGuidance(project).get(versionKey(version))
}

export type GuidanceDiff = Readonly<{
  changed: readonly ReviewCriterion[]
  removed: readonly ReviewCriterion[]
  unaffected: readonly ReviewCriterion[]
  rewritten: readonly RewrittenCriterion[]
}>

// Follow the project's pick for the direction item forward from the pinned version. The
// shared store's latest value reaches the fold as the guidance snapshot.
export const latestDirection = (
  project: Project, version: DirectionVersion, _excluded?: ProposalKey,
): DirectionVersion => {
  const item = { kind: 'Direction' as const, name: version.value.name }
  const pick = projectPicks(project).get(versionKey(item))
  if (!pick || pick.number <= version.number) return version
  const value = projectGuidance(project).get(versionKey(pick))
  return value?._tag === 'Direction'
    ? { number: pick.number, acceptedIn: project.changedIn, value } : version
}

// A pinned version is in the accepted lineage when it names the same direction item and its
// shared version number is not newer than the accepted one.
export type Lineage = 'Inside' | 'Outside'

export const directionInLineage = (
  _project: Project, pinned: DirectionVersion, accepted: Version, _excluded?: ProposalKey,
): Lineage => accepted.kind === 'Direction' && String(accepted.name) === String(pinned.value.name) &&
  pinned.number <= accepted.number ? 'Inside' : 'Outside'

// Full schema equivalence as a multiset: an ordinal move is not a change and equal
// duplicates match one-to-one. When the caller knows each criterion's standard position, a
// removed and an added criterion at the same position are also reported as one rewrite.
export const criterionMultiset = (
  before: readonly ReviewCriterion[], after: readonly ReviewCriterion[],
  slots?: Readonly<{
    before: readonly (string | undefined)[]
    after: readonly (string | undefined)[]
  }>,
): GuidanceDiff => {
  const remaining = before.map((criterion, index) => ({ criterion, index }))
  const unaffected: ReviewCriterion[] = []
  const changed: { readonly criterion: ReviewCriterion; readonly index: number }[] = []
  for (const [index, item] of after.entries()) {
    const at = remaining.findIndex(({ criterion }) => JSON.stringify(criterion) === JSON.stringify(item))
    if (at < 0) changed.push({ criterion: item, index })
    else {
      remaining.splice(at, 1)
      unaffected.push(item)
    }
  }
  const rewritten: RewrittenCriterion[] = []
  if (slots !== undefined) {
    const used = new Set<number>()
    for (const now of changed) {
      const slot = slots.after[now.index]
      if (slot === undefined) continue
      const at = remaining.findIndex(({ index }, position) =>
        !used.has(position) && slots.before[index] === slot)
      if (at < 0) continue
      used.add(at)
      rewritten.push({ was: remaining[at]!.criterion, now: now.criterion })
    }
  }
  return {
    changed: changed.map(({ criterion }) => criterion),
    removed: remaining.map(({ criterion }) => criterion),
    unaffected,
    rewritten,
  }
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
export const proposalArtifactDiff = (project: Project, proposal: Proposal): ArtifactDiff => {
  if (proposal.subject.value._tag !== 'Direction') return { added: [], removed: [], unchanged: [] }
  const item = proposalItem(proposal)
  const basis = proposal.basis._tag === 'Version' ? proposal.basis.version : item && proposalVersion(proposal)
  const before = basis ? guidanceValue(project, basis) : undefined
  return directionArtifactDiff(before?._tag === 'Direction' ? before.artifacts : [], proposal.subject.value.artifacts)
}

// Artifact names a direction proposal adds beyond what the active/started project already approves.
// One source for both requiredFollowing's Project.apply companion and project-activation's apply.
export const newApprovedArtifacts = (project: Project, proposal: Proposal): readonly Artifact['name'][] => {
  if (proposal.subject.value._tag !== 'Direction') return []
  const { phase } = project
  if (phase._tag !== 'Active' && phase._tag !== 'Started') return []
  return proposalArtifactDiff(project, proposal).added
    .map(({ name }) => name)
    .filter((name) => !phase.artifacts.includes(name))
}

const withDirection = (task: Task, direction: DirectionVersion): Task => ({ ...task, direction })

// Each criterion's standard position: rules in order within the standard that contains them.
// A rule that moved between standards is not a rewrite, and neither is a contract promise.
const criterionSlots = (
  task: Task, direction: DirectionVersion, criteria: readonly ReviewCriterion[],
): readonly (string | undefined)[] => {
  const rules = taskStandards(withDirection(task, direction))
    .flatMap((standard) => standard.rules.map((_, index) => `${standard.name}\u0000${index}`))
  let rule = 0
  return criteria.map((criterion) => {
    if (criterion._tag === 'Rule') return rules[rule++]
    if (criterion._tag === 'Standard') return `standard\u0000${criterion.name}`
    if (criterion._tag === 'Direction') return `direction\u0000${criterion.name}`
    return undefined
  })
}

// Compare the task's own review tier under its pinned value and a newer accepted value.
// Contract criteria come from pinned part results and are identical on both sides.
export const guidanceDiff = (
  project: Project, task: Task, before: DirectionVersion, after: DirectionVersion,
): GuidanceDiff => {
  const beforeCriteria = taskReviewCriteria(project, withDirection(task, before))
  const afterCriteria = taskReviewCriteria(project, withDirection(task, after))
  return criterionMultiset(beforeCriteria, afterCriteria, {
    before: criterionSlots(task, before, beforeCriteria),
    after: criterionSlots(task, after, afterCriteria),
  })
}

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
