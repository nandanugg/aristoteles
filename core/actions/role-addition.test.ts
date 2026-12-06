import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from './proposal.ts'
import { activateTasks, send } from '../../src/store/task.probe.ts'
import { startWork } from '../../src/store/project-activation.probe.ts'
import { acceptStaffing, cliProposal, evidence, proposeStaffing } from '../../src/store/proposal.probe.ts'
import { create, open, session, staff, startFixtureSession, subscription, withJournal } from '../../src/store/project.probe.ts'
import {
  ProposalKey, ProposalValue, responsibilityOf, RoleKey, StaffingPlan, TaskKey,
  type Of, type Project,
  AiStaff } from '../schema/project.ts'

const roleKey = RoleKey.make('role:writer')
const newRole = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name: 'Writer', summary: 'Write results', introduction: 'Read the brief and the direction.',
  duties: ['Write the assigned result.'],
})
const coverAll = (project: Project): Of<typeof StaffingPlan> => {
  const assigned = Schema.decodeUnknownSync(AiStaff)({ ...staff, roles: [...project.roles.keys()] })
  return { staff: new Map([[staff.key, assigned]]), subscriptions: new Map([[subscription.key, subscription]]) }
}
const proposeRole = (journal: Parameters<typeof cliProposal>[0], project: Project, key: Of<typeof ProposalKey>) => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: newRole } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing role proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review', input: { facts: evidence('Holds', 'Role') } },
    { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  return yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
})

test('a work role is added by an accepted proposal and needs staffing before a task uses it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    // Opening supplies only the two project roles and a host for them.
    expect([...created.state.roles.keys()].map(String)).toEqual(['role:host', 'role:pipeline'])
    const active = yield* startWork(journal, yield* activateTasks(journal, created.state))
    const live = yield* startFixtureSession(journal, active.state)

    const accepted = yield* proposeRole(journal, live.state, ProposalKey.make('proposal:writer'))
    const added = accepted.state.roles.get(roleKey)
    expect(added).toMatchObject({ _tag: 'Work', name: 'Writer', key: roleKey })
    expect(String(added?.responsibility.value.summary)).toBe('Write results')

    // A role key that already exists is refused at open, not only at the owner's acceptance.
    const collision = yield* Effect.result(cliProposal(journal, accepted.state, {
      line: 'Proposal', key: ProposalKey.make('proposal:host'), move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole },
    }))
    expect(collision).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(accepted.state.proposals.has(ProposalKey.make('proposal:host'))).toBe(false)

    // The new role has no staff: sending a task to it is refused.
    const writer = accepted.state.roles.get(roleKey)!
    const before = yield* Effect.result(send(journal, accepted.state.read, TaskKey.make('task:writer-before'), writer))
    expect(before).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(accepted.state.tasks.has(TaskKey.make('task:writer-before'))).toBe(false)

    // A staffing plan that omits the new role cannot be proposed, so no role is removed.
    const keep = coverAll(accepted.state)
    const missing = { staff: new Map([[staff.key, Schema.decodeUnknownSync(AiStaff)({ ...staff,
      roles: [...accepted.state.roles.keys()].filter((key) => key !== roleKey) })]]) }
    const refusedPlan = yield* Effect.result(proposeStaffing(journal, accepted.state,
      { ...missing, subscriptions: keep.subscriptions }, ProposalKey.make('proposal:drop-writer')))
    expect(refusedPlan).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(accepted.state.roles.has(roleKey)).toBe(true)

    const staffed = yield* acceptStaffing(journal, accepted.state, coverAll(accepted.state))
    const sent = yield* send(journal, staffed.read, TaskKey.make('task:writer-after'), writer)
    expect(sent.state.tasks.get(TaskKey.make('task:writer-after'))?.role).toBe(roleKey)
    // Adding the role and the staffing changed no other role.
    expect([...staffed.roles.keys()].map(String)).toEqual(['role:host', 'role:pipeline', 'role:writer'])

    // The new role is edited by a Responsibility proposal and stays in the map.
    const responsibility = { _tag: 'Responsibility' as const, role: roleKey, summary: 'Write clearer results',
      introduction: 'Read the brief and the direction.', duties: ['Write the assigned result.'] }
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:writer-responsibility') } as const
    const drafted = yield* cliProposal(journal, sent.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: responsibility,
    } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: responsibility } })
    const proposal = submitted.state.proposals.get(line.key)
    if (!proposal) throw new Error('Missing responsibility proposal')
    const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { facts: evidence('Holds', 'Responsibility') } },
      { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
    const edited = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    expect(Number(responsibilityOf(edited.state, roleKey)?.number)).toBe(2)
    expect(String(responsibilityOf(edited.state, roleKey)?.value.summary)).toBe('Write clearer results')
    expect([...edited.state.roles.keys()].map(String)).toEqual(['role:host', 'role:pipeline', 'role:writer'])
  }))),
), 30_000)
