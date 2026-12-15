// The page's derived words over the domain: every value here is computed from the project the
// journal folded and the engine's own derivations. There is no page record type that holds state
// the domain could have; a need the domain does not spell out is a function over the same
// records, so the CLI and the page read one model.
import {
  capacity, Markdown, roleOf, staffModelForRole, taskRole,
  type Of, type Project, type Role, type Staff, type StaffSession, type Task,
} from '../../../core/schema/project.ts'
import { estimateWords } from '../../../core/derived/project/usage.ts'
export { addressWords, threadHref } from '../../words/project.ts'
export { estimateWords }
export { staffingRows, subscriptionsInUse, subscriptionsOf } from '../../../core/derived/project/staff-rows.ts'
export type { StaffSessionRow, StaffingRow } from '../../../core/derived/project/staff-rows.ts'
export { proposalActions } from '../../../core/derived/project/review.ts'
export type { ProposalAction } from '../../../core/derived/project/review.ts'
export type { Provider, Quota, QuotaWindow } from '../../../core/derived/project/quota.ts'
import type { StaffingRow } from '../../../core/derived/project/staff-rows.ts'

export const capacityWords = (value: NonNullable<ReturnType<typeof capacity>>): readonly Of<typeof Markdown>[] => [
  Markdown.make(`${value.liveSessions} live · ${value.sessionLimit._tag === 'Limited'
    ? value.sessionLimit.max + ' sessions' : 'unlimited sessions'}`),
  Markdown.make(`${value.usedSubagents} subagents in use`),
]

// A role's position in the project's role record: Host or Pipeline, else a Work role.
export const roleKindWords = (project: Project, role: Role): 'Host' | 'Pipeline' | 'Work' =>
  role.key === project.roles.host.key ? 'Host'
    : role.key === project.roles.pipeline.key ? 'Pipeline' : 'Work'

// The model that works a role: a subagent's model when the role is in its subagent roles,
// else the staff member's own model.
export const roleModel = (staff: Staff, role: Role['key']): string =>
  String(staffModelForRole(staff, role))

export const subagentLimit = (staff: Staff): number =>
  staff.subagents._tag === 'Present' ? Number(staff.subagents.count) : 0

// A staff member's subagents as the owner reads them: none, or the count, model and the role
// names the subagents work.
export const subagentRolesWords = (project: Project, staff: Staff): string => {
  if (staff.subagents._tag === 'None') return ''
  const roles = staff.subagents.roles.map((key) => roleOf(project.roles, key)?.name ?? key).join(', ')
  return `${staff.subagents.model}${roles ? ` · ${roles}` : ''}`
}
export const subagentsWords = (project: Project, staff: Staff): string =>
  staff.subagents._tag === 'None' ? 'None' : `${staff.subagents.count} · ${subagentRolesWords(project, staff)}`

// A session's state as the old status colours, and the words for where it runs. The staff
// screen, the role directory and the terminal view share them.
export const sessionStatusClass = (session: StaffSession): string =>
  session._tag === 'Live' ? 'run'
    : session._tag === 'Paused' ? 'waits'
      : session._tag === 'Starting' ? 'starting' : 'closed'


// A staff row's words: the role names it serves.
export const rowRoleWords = (project: Project, row: StaffingRow): readonly Of<typeof Markdown>[] =>
  row._tag === 'Unstaffed' ? [] : row.staff.roles.map((key) => Markdown.make(roleOf(project.roles, key)?.name ?? key))

export const taskRoleName = (project: Project, task: Task): string => {
  const key = taskRole(task)
  return roleOf(project.roles, key)?.name ?? key
}
