import type { Project, StaffingPlan } from '../../schema/project.ts'

// The plan the project runs on, whether it is still being reviewed or already accepted.
// A page need, not a second record: the two domain shapes are read as the one plan.
export const staffingPlanOf = (project: Project): StaffingPlan =>
  project.staffing._tag === 'StaffingAccepted' ? project.staffing.version.value : project.staffing
