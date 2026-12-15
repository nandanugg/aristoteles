import { Effect, Schema } from 'effect'
import { cliProposal, direction, proposeStaffing, stagesAndRelations } from './proposal.probe.ts'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import {
  ApprovedFiles, Direction, ProposalKey, staffedIn, SessionCount, StaffSessionKey, SubagentCount,
  type Project, StaffingPlan, Staff, rolesOf,
} from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import { startSession, create, ownerInput, role, session, staff, subscription } from './project.probe.ts'

export const maker = role('maker')
export const initialStaffing = (limit: 1 | 2 = 2): StaffingPlan => {
  const limited = { ...subscription, sessions: { _tag: 'Limited', max: SessionCount.make(limit) } } as const
  const host = Schema.decodeUnknownSync(Staff)({ ...staff,
    subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: staff.roles } })
  const other = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:other', roles: [maker.key],
    subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: [maker.key] } })
  return { staff: new Map([[host.key, host], [other.key, other]]), subscriptions: new Map([[limited.key, limited]]) }
}
const activationFiles = Schema.decodeUnknownSync(ApprovedFiles)([{ path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' }])
export const sharedStaffing = (journal: Journal) => Effect.gen(function* () {
  yield* create(journal, [maker])
  const project = yield* readOpenProject(journal)
  const plan = initialStaffing()
  const staffingKey = ProposalKey.make('proposal:staffing-' + project.read)
  const proposed = yield* proposeStaffing(journal, project, plan, staffingKey)
  const submittedStaffing = yield* cliProposal(journal, proposed.state, {
    line: 'Proposal', key: staffingKey, move: 'submit',
    input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
  })
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, rolesOf(submittedStaffing.state).map((entry) => ({
      name: String(entry.name), role: entry.key,
    }))),
  })
  const directionKey = ProposalKey.make('proposal:direction-' + submittedStaffing.state.read)
  const drafted = yield* cliProposal(journal, submittedStaffing.state, {
    line: 'Proposal', key: directionKey, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, value: selected, previous: { _tag: 'None' } },
  })
  const submittedDirection = yield* cliProposal(journal, drafted.state, {
    line: 'Proposal', key: directionKey, move: 'submit', input: { value: selected },
  })
  const activating = yield* ownerInput(journal, {
    read: submittedDirection.state.read, line: 'Project', move: 'next', input: { files: activationFiles },
  })
  const bootstrapKey = StaffSessionKey.make('session:shared-bootstrap')
  const started = yield* startSession(journal, activating.state, {
    key: bootstrapKey, staff: staff.key, staffedIn: staffedIn(activating.state), address: session.address,
  })
  yield* observeSession(journal, started.state, bootstrapKey, 'Ended')
  return yield* readOpenProject(journal)
})
export const launchStaff = (journal: Journal, project: Project, index: 0 | 1, lifetime: 1 | 2) =>
  startSession(journal, project, {
    key: StaffSessionKey.make('session:' + lifetime), staff: [...initialStaffing().staff.keys()][index]!,
    staffedIn: staffedIn(project), address: session.address,
  })
