// The card title names a proposal value's own record. A Role proposal (4a) names its role; a
// value arm this page does not know yet still shows the name it carries. Shared by the
// pipeline card labels (work-pipeline.ts).
import { roleOf, type Project, type ProposalValue } from '../../../core/schema/project.ts'

const nameIn = (value: object): string | undefined => {
  const name = (value as { readonly name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}

export const proposalTitle = (project: Project, value: ProposalValue): string => {
  if (value._tag === 'Staffing') return 'Staffing'
  if (value._tag === 'Direction') return value.name
  if (value._tag === 'Contract') return 'Contract'
  if (value._tag === 'Responsibility') return roleOf(project.roles, value.role)?.name ?? value.role
  if (value._tag === 'Role') return value.name
  if (value._tag === 'Removed') return `Remove ${roleOf(project.roles, value.role)?.name ?? value.role}`
  if (value._tag === 'Settings') return 'Project settings'
  return nameIn(value) ?? 'Proposal'
}
