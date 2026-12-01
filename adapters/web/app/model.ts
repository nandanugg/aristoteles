// The page's derived words over the domain: every value here is computed from the project the
// journal folded and the engine's own derivations. There is no page record type that holds state
// the domain could have; a need the domain does not spell out is a function over the same
// records, so the CLI and the page read one model.
import {
  capacity, Markdown, roleOf, taskRole,
  type Of, type Project, type StaffSession, type Task,
} from '../../../core/schema/project.ts'
import { acceptedDirections } from '../../../core/derived/project/next-step.ts'
import { staffingPlanOf } from '../../../core/derived/project/staffing.ts'
import { estimateWords } from '../../../core/derived/project/usage.ts'
export { estimateWords }
export { staffingRows, subscriptionsInUse, subscriptionsOf } from '../../../core/derived/project/staff-rows.ts'
export type { StaffSessionRow, StaffingRow } from '../../../core/derived/project/staff-rows.ts'
export { proposalActions } from '../../../core/derived/project/review.ts'
export type { ProposalAction } from '../../../core/derived/project/review.ts'
import type { StaffingRow } from '../../../core/derived/project/staff-rows.ts'

export const capacityWords = (value: NonNullable<ReturnType<typeof capacity>>): readonly Of<typeof Markdown>[] => [
  Markdown.make(`${value.liveSessions} live · ${value.sessionLimit._tag === 'Limited'
    ? value.sessionLimit.max + ' sessions' : 'unlimited sessions'}`),
  Markdown.make(`${value.usedSubagents}/${value.usedSubagents + value.freeSubagents} subagents in use`),
]

// A session's state as the old status colours, and the one predicate that says whether it
// still holds a pane. The staff screen, the role directory and the terminal view share them.
export const sessionStatusClass = (session: StaffSession): string =>
  session._tag === 'Live' ? 'run'
    : session._tag === 'Paused' ? 'waits'
      : session._tag === 'Starting' ? 'starting' : 'closed'

export const hasPane = (session: StaffSession): session is Extract<StaffSession, { _tag: 'Live' | 'Paused' }> =>
  session._tag === 'Live' || session._tag === 'Paused'

export const paneAddress = (session: StaffSession): string | undefined =>
  hasPane(session) ? session.pane.address : undefined

// The plan itself, for the gear's subscription list.
export const planOf = (project: Project) => staffingPlanOf(project)

// The accepted directions, newest first, as the sidebar's cards.
export const directionCards = (project: Project) => acceptedDirections(project)

// A staff row's words: the role names it serves.
export const rowRoleWords = (project: Project, row: StaffingRow): readonly Of<typeof Markdown>[] =>
  row._tag === 'Unstaffed' ? [] : row.staff.roles.map((key) => Markdown.make(roleOf(project, key)?.name ?? key))

export const taskRoleName = (project: Project, task: Task): string => {
  const key = taskRole(task)
  return roleOf(project, key)?.name ?? key
}
