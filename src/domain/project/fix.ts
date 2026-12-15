import { Schema } from 'effect'
import { acceptedContract } from './contract.ts'
import { staffOf } from './staff.ts'
import { parentOf } from './task-tree.ts'
import type { RaisedCause, Task, TaskPhase } from './task.ts'
import type { Project } from './records.ts'
import { Rationale, TaskKey, type Name, type Of } from './values.ts'
import type { ProposalValue } from './proposal.ts'

export const Assessment = Schema.Struct({
  missed: Schema.Literals(['Staff', 'Guidance', 'MovingArtifact']), why: Rationale,
})
export type Assessment = Of<typeof Assessment>
export const Fix = Schema.Union([
  Schema.TaggedStruct('Unassessed', {}),
  Schema.TaggedStruct('Assessed', { assessment: Assessment }),
])
export type Fix = Of<typeof Fix>

export const pipelineStaff = (
  project: Project, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  const role = project.roles.pipeline
  return staffOf(project, role.key, guidance)
}

const staffFixReason = (reason: Extract<RaisedCause, { _tag: 'Work' }>['reason']): boolean =>
  reason === 'Tries' || reason === 'Misses' || reason === 'NoRule' || reason === 'ContractWrong'

export const assessmentEligibility = ({ cause, retained }: Extract<TaskPhase, { _tag: 'Raised' }>) => {
  const reason = cause._tag === 'Work' ? cause.reason : undefined
  return retained._tag === 'Retained' &&
  (retained.result._tag === 'Attempt' || retained.result._tag === 'CollectedResults') &&
  (reason !== undefined && staffFixReason(reason))
    ? 'Allowed' : 'WrongMove'
}

export const takeAsIsEligibility = ({ cause, retained }: Extract<TaskPhase, { _tag: 'Raised' }>) => {
  const reason = cause._tag === 'Work' ? cause.reason : undefined
  return retained._tag === 'Retained' &&
    (cause._tag === 'Budget' || (reason !== undefined && staffFixReason(reason)))
    ? 'Allowed' : 'WrongMove'
}

const leafContractFix = (task: Task) => {
  const { phase } = task
  return task.work._tag === 'Leaf' && phase._tag === 'Raised' &&
    phase.fix._tag === 'Assessed' && phase.fix.assessment.missed === 'Guidance' &&
    phase.cause._tag === 'Work' && phase.cause.reason === 'ContractWrong'
}

// A leaf broken promise is fixed by replacing its parent’s contract: the parent’s role
// drafts that Proposal<Contract>, because a leaf has no contract to replace itself. The
// fix stays due while the accepted contract still names a promise the review broke.
export const contractFixParent = (project: Project, task: Task): Task | undefined => {
  if (!leafContractFix(task)) return undefined
  const { phase } = task
  if (phase._tag !== 'Raised' || phase.retained._tag !== 'Retained') return undefined
  const { retained } = phase
  if (retained.result._tag !== 'Attempt' || retained.feedback._tag !== 'BrokenPromise') return undefined
  const parent = parentOf(project, task.key)
  if (!parent || parent.work._tag !== 'Parent') return undefined
  const accepted = acceptedContract(project, parent.key)
  const broken = retained.feedback.promises.map(({ text }) => text)
  return !accepted || accepted.value.promises.some((text) => broken.includes(text)) ? parent : undefined
}

// A fix is a direction, staffing or contract proposal tied to the raised task. A
// contract names its parent, so a pre-split contract on a split parent is only
// pending while that parent is raised for ContractWrong. A leaf raised for a broken
// promise names its parent instead; that replacement contract is its pending fix.
export const pendingFix = (project: Project, task: Of<typeof TaskKey>) => {
  const raised = project.tasks.get(task)
  const contractParent = raised ? contractFixParent(project, raised) : undefined
  return [...project.proposals.values()].find(({ subject, phase }) =>
    phase._tag !== 'Accepted' && phase._tag !== 'Removed' &&
    ((subject._tag === 'Fix' && subject.task === task) ||
      (subject._tag === 'Contract' && subject.parent === task &&
        project.tasks.get(task)?.phase._tag === 'Raised') ||
      (contractParent !== undefined && subject._tag === 'Contract' && subject.parent === contractParent.key)))
}

// A pre-split or replacement contract that is still open for its parent, even
// after the parent leaves Raised for a terminal phase.
export const pendingContract = (project: Project, task: Of<typeof TaskKey>) =>
  [...project.proposals.values()].find(({ subject, phase }) =>
    phase._tag !== 'Accepted' && phase._tag !== 'Removed' &&
    subject._tag === 'Contract' && subject.parent === task)

export type FixDuty = 'Assess' | 'DraftFix' | 'TryAgain'

export const fixDuty = (project: Project, task: Task): FixDuty | undefined => {
  const { phase } = task
  if (phase._tag !== 'Raised' || assessmentEligibility(phase) !== 'Allowed') return undefined
  if (phase.fix._tag === 'Unassessed') return 'Assess'
  // The parent’s role drafts the replacement contract for a leaf’s broken promise; the
  // pipeline never drafts one it cannot write.
  if (leafContractFix(task)) return undefined
  const proposal = pendingFix(project, task.key)
  if (proposal) {
    if (proposal.phase._tag !== 'Drafting') return undefined
    return proposal.phase.feedback._tag === 'Owner' && proposal.changedIn > task.changedIn ? 'Assess' : 'DraftFix'
  }
  switch (phase.fix.assessment.missed) {
    case 'Staff':
    case 'MovingArtifact':
      // A parent has no Sent attempt to retry; the guidance fix is its only fix path.
      return task.work._tag === 'Leaf' && task.automaticRetry._tag === 'Available' ? 'TryAgain' : 'DraftFix'
    case 'Guidance': return 'DraftFix'
  }
}
