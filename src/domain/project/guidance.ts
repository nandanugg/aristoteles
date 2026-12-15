import { DirectionVersion as DirectionVersionSchema, type Artifact } from './direction.ts'
import { proposalItem, proposalVersion, type Proposal, type ProposalValue } from './proposal.ts'
import type { Project } from './records.ts'
import type { ReviewCriterion } from './review.ts'
import { taskReviewCriteria, taskStandards, type Task, type TaskOutcome } from './task.ts'
import { Version, guidanceKey, latestGuidance, latestGuidanceItems } from './version.ts'
import { Name, ProposalKey as ProposalKeyValue, type Of } from './values.ts'

type DirectionVersion = Of<typeof DirectionVersionSchema>
type ProposalKey = Of<typeof ProposalKeyValue>

// A criterion that changed in place: the same standard position, reworded. It appears only
// in the rewritten pair, never again in changed or removed.
export type RewrittenCriterion = Readonly<{ was: ReviewCriterion; now: ReviewCriterion }>

// The value a reference names. The shared snapshot holds every committed version, so an
// older reference resolves; a proposal value is only the request record.
export const guidanceValue = (
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, version: Version,
): ProposalValue | undefined => guidance.get(guidanceKey(version))

// `changed` lists added criteria and `removed` lists removed criteria; a rewritten criterion
// appears only in `rewritten` as its before/after pair, never duplicated in the other lists.
export type GuidanceDiff = Readonly<{
  changed: readonly ReviewCriterion[]
  removed: readonly ReviewCriterion[]
  unaffected: readonly ReviewCriterion[]
  rewritten: readonly RewrittenCriterion[]
}>

// Follow the direction item forward to its latest shared version. The shared store's latest
// value reaches the fold as the guidance snapshot.
export const latestDirection = (
  _project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  version: DirectionVersion, _excluded?: ProposalKey,
): DirectionVersion => {
  const latest = latestGuidance(guidance, 'Direction', version.value.name)
  return latest && latest.number > version.number && latest.value._tag === 'Direction'
    ? { number: latest.number, value: latest.value } : version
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
  const rewrittenNow = new Set<number>()
  const rewrittenWas = new Set<number>()
  if (slots !== undefined) {
    const used = new Set<number>()
    for (const now of changed) {
      const slot = slots.after[now.index]
      if (slot === undefined) continue
      const at = remaining.findIndex(({ index }, position) =>
        !used.has(position) && slots.before[index] === slot)
      if (at < 0) continue
      used.add(at)
      rewrittenWas.add(at)
      rewrittenNow.add(now.index)
      rewritten.push({ was: remaining[at]!.criterion, now: now.criterion })
    }
  }
  // A rewritten criterion is listed once as a pair, never again as an addition or removal.
  return {
    changed: changed.filter(({ index }) => !rewrittenNow.has(index)).map(({ criterion }) => criterion),
    removed: remaining.filter((_, position) => !rewrittenWas.has(position)).map(({ criterion }) => criterion),
    unaffected,
    rewritten,
  }
}

// A direction's artifacts are compared by full value as a multiset: an artifact whose access,
// count or brief changed is a removal of the old and an addition of the new, and equal
// duplicates match one-to-one.
export type ArtifactDiff = Readonly<{
  added: readonly Artifact[]
  removed: readonly Artifact[]
}>

export const directionArtifactDiff = (before: readonly Artifact[], after: readonly Artifact[]): ArtifactDiff => {
  const remaining = [...before]
  const added: Artifact[] = []
  for (const artifact of after) {
    const index = remaining.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(artifact))
    if (index < 0) added.push(artifact)
    else remaining.splice(index, 1)
  }
  return { added, removed: remaining }
}

// What a direction proposal changes about its artifact set: the basis version's artifacts
// against the value it proposes. Any other proposal changes no artifacts.
export const proposalArtifactDiff = (
  _project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, proposal: Proposal,
): ArtifactDiff => {
  if (proposal.subject.value._tag !== 'Direction') return { added: [], removed: [] }
  const item = proposalItem(proposal)
  const basis = proposal.basis._tag === 'Version' ? proposal.basis.version : item && proposalVersion(proposal)
  const before = basis ? guidanceValue(guidance, basis) : undefined
  return directionArtifactDiff(before?._tag === 'Direction' ? before.artifacts : [], proposal.subject.value.artifacts)
}

// Artifact names a direction proposal adds beyond what the active/started project already approves.
// One source for both requiredFollowing's Project.apply companion and project-activation's apply.
export const newApprovedArtifacts = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, proposal: Proposal,
): readonly Artifact['name'][] => {
  if (proposal.subject.value._tag !== 'Direction') return []
  const { phase } = project
  if (phase._tag !== 'Active' && phase._tag !== 'Started') return []
  return proposalArtifactDiff(project, guidance, proposal).added
    .map(({ name }) => name)
    .filter((name) => !phase.artifacts.includes(name))
}

// Every artifact declared by a latest accepted direction is approved implicitly when the
// project is active; the owner never chooses a subset.
export const approvedArtifacts = (
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): readonly Artifact['name'][] => {
  const names: Artifact['name'][] = []
  for (const { value } of latestGuidanceItems(guidance, 'Direction'))
    if (value._tag === 'Direction') for (const artifact of value.artifacts)
      if (!names.includes(artifact.name)) names.push(artifact.name)
  return names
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
