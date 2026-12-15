// The page's derived words over the domain: every value here is computed from the project the
// journal folded and the engine's own derivations. There is no page record type that holds state
// the domain could have; a need the domain does not spell out is a function over the same
// records, so the CLI and the page read one model.
import { roleOf, type Project, type Staff } from '../../../core/schema/project.ts'
import { estimateWords } from '../../../core/derived/project/usage.ts'
export { threadHref } from '../../words/project.ts'
export { estimateWords }

// A staff member's subagents as the owner reads them: none, or the count, model and the role
// names the subagents work.
export const subagentRolesWords = (project: Project, staff: Staff): string => {
  if (staff.subagents._tag === 'None') return ''
  const roles = staff.subagents.roles.map((key) => roleOf(project.roles, key)?.name ?? key).join(', ')
  return `${staff.subagents.model}${roles ? ` · ${roles}` : ''}`
}
export const subagentsWords = (project: Project, staff: Staff): string =>
  staff.subagents._tag === 'None' ? 'None' : `${staff.subagents.count} · ${subagentRolesWords(project, staff)}`
