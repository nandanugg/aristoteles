// The card title names a proposal value's own record. Shared by the pipeline card labels
// (work-pipeline.ts).
import { roleOf, type Project, type ProposalValue } from '../../../core/schema/project.ts'

export const proposalTitle = (project: Project, value: ProposalValue): string => {
  switch (value._tag) {
    case 'Staffing': return 'Staffing'
    case 'Direction': return value.name
    case 'Contract': return 'Contract'
    case 'Settings': return 'Project settings'
    case 'Role': {
      switch (value.change._tag) {
        case 'Added': return value.change.name
        case 'Edited': return roleOf(project.roles, value.change.role)?.name ?? value.change.role
        case 'Removed': return `Remove ${roleOf(project.roles, value.change.role)?.name ?? value.change.role}`
        default: {
          const exhaustive: never = value.change
          return exhaustive
        }
      }
    }
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}
