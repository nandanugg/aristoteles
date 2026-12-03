import { Schema } from 'effect'
import { rolesOf } from './roles.ts'
import { staffOf } from './staff.ts'
import type { Task, TaskPhase } from './task.ts'
import type { Project } from './records.ts'
import { Rationale, TaskKey, type Of } from './values.ts'

export const Assessment = Schema.Struct({
  missed: Schema.Literals(['Staff', 'Guidance', 'MovingTarget']), why: Rationale,
})
export type Assessment = Of<typeof Assessment>
export const Fix = Schema.Union([
  Schema.TaggedStruct('Unassessed', {}),
  Schema.TaggedStruct('Assessed', { assessment: Assessment }),
])
export type Fix = Of<typeof Fix>

export const pipelineStaff = (project: Project) => {
  const role = rolesOf(project).find(({ _tag }) => _tag === 'Pipeline')
  return role && staffOf(project, role.key)
}

export const assessmentEligibility = ({ cause, retained }: Extract<TaskPhase, { _tag: 'Raised' }>) => {
  const reason = cause._tag === 'Work' ? cause.reason : 'TooBig'
  return retained._tag === 'Retained' &&
  (retained.result._tag === 'Attempt' || retained.result._tag === 'CollectedResults') &&
  (reason === 'Tries' || reason === 'Misses' || reason === 'NoRule' || reason === 'ContractWrong')
    ? 'Allowed' : 'WrongMove'
}

export const takeAsIsEligibility = ({ cause, retained }: Extract<TaskPhase, { _tag: 'Raised' }>) => {
  const reason = cause._tag === 'Work' ? cause.reason : 'TooBig'
  return retained._tag === 'Retained' && (reason === 'Tries' || reason === 'Misses' || reason === 'NoRule' || reason === 'ContractWrong') ? 'Allowed' : 'WrongMove'
}

// A fix is a direction, staffing or contract proposal tied to the raised task. A
// contract names its parent, so a pre-split contract on a split parent is only
// pending while that parent is raised for ContractWrong.
export const pendingFix = (project: Project, task: Of<typeof TaskKey>) =>
  [...project.proposals.values()].find(({ subject, phase }) =>
    phase._tag !== 'Accepted' && phase._tag !== 'Removed' &&
    ((subject._tag === 'Fix' && subject.task === task) ||
      (subject._tag === 'Contract' && subject.parent === task &&
        project.tasks.get(task)?.phase._tag === 'Raised')))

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
  const proposal = pendingFix(project, task.key)
  if (proposal) {
    if (proposal.phase._tag !== 'Drafting') return undefined
    return proposal.phase.feedback._tag === 'Owner' && proposal.changedIn > task.changedIn ? 'Assess' : 'DraftFix'
  }
  switch (phase.fix.assessment.missed) {
    case 'Staff':
    case 'MovingTarget':
      // A parent has no Sent attempt to retry; the guidance fix is its only fix path.
      return task.work._tag === 'Leaf' && phase.automaticRetry === 'Available' ? 'TryAgain' : 'DraftFix'
    case 'Guidance': return 'DraftFix'
  }
}
