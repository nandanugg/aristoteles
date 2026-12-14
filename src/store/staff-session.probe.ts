import { Effect, Schema } from 'effect'
import { acceptStaffing } from './proposal.probe.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { staffedIn, SessionCount, StaffSessionKey, SubagentCount, type Project, type StaffingPlan, Staff } from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import { startSession, create, role, session, staff, subscription } from './project.probe.ts'

export const maker = role('maker')
export const initialStaffing = (limit: 1 | 2 = 2): StaffingPlan => {
  const limited = { ...subscription, sessions: { _tag: 'Limited', max: SessionCount.make(limit) } } as const
  const host = Schema.decodeUnknownSync(Staff)({ ...staff,
    subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: staff.roles } })
  const other = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:other', roles: [maker.key],
    subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: [maker.key] } })
  return { staff: new Map([[host.key, host], [other.key, other]]), subscriptions: new Map([[limited.key, limited]]) }
}
export const sharedStaffing = (journal: Journal) => Effect.gen(function* () {
  yield* create(journal, [maker])
  const project = yield* readOpenProject(journal)
  yield* acceptStaffing(journal, project, initialStaffing())
  return yield* readOpenProject(journal)
})
export const launchStaff = (journal: Journal, project: Project, index: 0 | 1, lifetime: 1 | 2) =>
  startSession(journal, project, {
    key: StaffSessionKey.make('session:' + lifetime), staff: [...initialStaffing().staff.keys()][index]!,
    staffedIn: staffedIn(project), address: session.address,
  })
