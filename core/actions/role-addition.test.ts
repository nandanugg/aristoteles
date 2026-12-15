import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectActivationFiles } from '../../adapters/live/activation.ts'
import { assignProposalReview } from './proposal.ts'
import { agree, startWork } from '../../src/store/project-activation.probe.ts'
import { acceptDirection, activateTasks, send } from '../../src/store/task.probe.ts'
import { acceptStaffing, cliProposal, direction, evidence, proposeStaffing, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { create, host, open, pipeline, session, staff, startFixtureSession, subscription, withJournal } from '../../src/store/project.probe.ts'
import {
  Direction, ProposalKey, ProposalValue, responsibilityOf, roleOf, rolesOf, RoleKey, StaffingPlan, TaskKey, taskRole,
  type Of, type Project,
  Staff } from '../schema/project.ts'

const roleKey = RoleKey.make('role:writer')
const newRole = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name: 'Writer', icon: 'https://example.test/roles/writer.svg', summary: { lead: 'Write results', points: ['Write results'] }, introduction: 'Read the brief and the direction.',
  duties: ['Write the assigned result.'],
})
const coverAll = (project: Project): Of<typeof StaffingPlan> => {
  const roles = rolesOf(project).map(({ key }) => key)
  const assigned = Schema.decodeUnknownSync(Staff)({ ...staff, roles,
    subagents: { _tag: 'Present', count: 2, model: staff.model, roles: roles.filter((key) => key === host.key || key === pipeline.key) } })
  return { staff: new Map([[staff.key, assigned]]), subscriptions: new Map([[subscription.key, subscription]]) }
}
const proposeRole = (journal: Parameters<typeof cliProposal>[0], project: Project, key: Of<typeof ProposalKey>) => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: newRole, risk: { _tag: 'None' } } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing role proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review', input: { facts: evidence('Holds', 'Role') } },
    { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  return yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
})

const roleFor = (name: 'Writer' | 'Publisher') => Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name, icon: `https://example.test/roles/${name.toLowerCase()}.svg`, summary: { lead: 'Write or publish results', points: ['Write or publish results'] }, introduction: 'Read the brief and the direction.',
  duties: ['Carry the assigned stage.'],
})
const publisherKey = RoleKey.make('role:publisher')
const rolePlan = (keys: readonly Of<typeof RoleKey>[]) => {
  const assigned = Schema.decodeUnknownSync(Staff)({ ...staff, roles: keys,
    subagents: { _tag: 'Present', count: 2, model: staff.model, roles: keys.filter((key) => key === host.key || key === pipeline.key) } })
  return { staff: new Map([[staff.key, assigned]]), subscriptions: new Map([[subscription.key, subscription]]) }
}
const opened = (journal: Parameters<typeof cliProposal>[0], project: Project, key: Of<typeof ProposalKey>, value: unknown) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key } as const
    const draft = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
    } })
    return yield* cliProposal(journal, draft.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
  })
const accepts = (journal: Parameters<typeof cliProposal>[0], project: Project, key: Of<typeof ProposalKey>) =>
  cliProposal(journal, project, { line: 'Proposal', key, move: 'accept', input: {} })

// An onboarding draft may name a role whose Role proposal is still live; the whole set is
// admitted at activation.
test('onboarding drafts may name live role proposals and activation admits them', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const writer = RoleKey.make('role:writer')
    const value = roleFor('Writer')
    const publisher = roleFor('Publisher')
    const directionValue = Schema.decodeUnknownSync(Direction)({
      ...direction,
      ...stagesAndRelations(direction, [
        { name: 'Write', role: writer },
        { name: 'Publish', role: publisherKey },
      ]),
    })
    const directionKey = ProposalKey.make('proposal:onboarding-direction')
    const writerKey = ProposalKey.make('proposal:writer')
    const publisherProposal = ProposalKey.make('proposal:publisher')
    const staffingKey = ProposalKey.make('proposal:onboarding-staffing')
    const plan = rolePlan([RoleKey.make('role:host'), RoleKey.make('role:pipeline'), writer, publisherKey])
    const drafted = yield* Effect.gen(function* () {
      const a = yield* opened(journal, created.state, writerKey, value)
      const b = yield* opened(journal, a.state, publisherProposal, publisher)
      const c = yield* opened(journal, b.state, directionKey, directionValue)
      return yield* opened(journal, c.state, staffingKey, { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' })
    })
    for (const key of [writerKey, publisherProposal, directionKey, staffingKey])
      expect(drafted.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    // The owner accepts the whole set, then activation admits it.
    const directed = yield* accepts(journal, drafted.state, directionKey)
    const wrote = yield* accepts(journal, directed.state, writerKey)
    const published = yield* accepts(journal, wrote.state, publisherProposal)
    const staffed = yield* accepts(journal, published.state, staffingKey)
    writeFileSync(join(dirname(dirname(path)), 'AGENTS.md'), '# Project\n')
    const files = yield* projectActivationFiles(dirname(dirname(path)))
    const activating = yield* agree(journal, staffed.state, files)
    expect(activating.state.phase._tag).toBe('Activating')
    expect(rolesOf(activating.state).map(({ key }) => String(key))).toEqual(expect.arrayContaining(['role:writer', 'role:publisher']))
  }))),
), 30_000)

test('activation refuses a direction role whose Role proposal was removed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const writer = RoleKey.make('role:writer')
    const publisher = roleFor('Publisher')
    const directionValue = Schema.decodeUnknownSync(Direction)({
      ...direction,
      ...stagesAndRelations(direction, [
        { name: 'Write', role: writer },
        { name: 'Publish', role: publisherKey },
      ]),
    })
    const directionKey = ProposalKey.make('proposal:onboarding-direction')
    const writerKey = ProposalKey.make('proposal:writer')
    const publisherProposal = ProposalKey.make('proposal:publisher')
    const staffingKey = ProposalKey.make('proposal:onboarding-staffing')
    const plan = rolePlan([RoleKey.make('role:host'), RoleKey.make('role:pipeline'), writer, publisherKey])
    const drafted = yield* Effect.gen(function* () {
      const a = yield* opened(journal, created.state, writerKey, roleFor('Writer'))
      const b = yield* opened(journal, a.state, publisherProposal, publisher)
      const c = yield* opened(journal, b.state, directionKey, directionValue)
      return yield* opened(journal, c.state, staffingKey, { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' })
    })
    const directed = yield* accepts(journal, drafted.state, directionKey)
    const wrote = yield* accepts(journal, directed.state, writerKey)
    const staffed = yield* accepts(journal, wrote.state, staffingKey)
    const removed = yield* cliProposal(journal, staffed.state, {
      line: 'Proposal', key: publisherProposal, move: 'remove', input: {},
    })
    writeFileSync(join(dirname(dirname(path)), 'AGENTS.md'), '# Project\n')
    const files = yield* projectActivationFiles(dirname(dirname(path)))
    const refused = yield* Effect.result(agree(journal, removed.state, files))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('role:publisher')
  }))),
), 30_000)

test('activation uses only in-force directions, so a new direction recovers a removed role', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const roleKey = RoleKey.make('role:x')
    const v1Value = Schema.decodeUnknownSync(Direction)({
      ...direction, ...stagesAndRelations(direction, [{ name: 'Write', role: roleKey }]),
    })
    const v1Key = ProposalKey.make('proposal:direction-v1')
    const v2Key = ProposalKey.make('proposal:direction-v2')
    const roleProposal = ProposalKey.make('proposal:x')
    const staffingKey = ProposalKey.make('proposal:onboarding-staffing')
    const draftedRole = yield* opened(journal, created.state, roleProposal, roleFor('Writer'))
    const draftedDirection = yield* opened(journal, draftedRole.state, v1Key, v1Value)
    const acceptedDirection = yield* accepts(journal, draftedDirection.state, v1Key)
    const removedRole = yield* cliProposal(journal, acceptedDirection.state, {
      line: 'Proposal', key: roleProposal, move: 'remove', input: {},
    })
    const plan = rolePlan([RoleKey.make('role:host'), RoleKey.make('role:pipeline')])
    const draftedStaffing = yield* opened(journal, removedRole.state, staffingKey, {
      ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing',
    })
    const staffed = yield* accepts(journal, draftedStaffing.state, staffingKey)
    writeFileSync(join(dirname(dirname(path)), 'AGENTS.md'), '# Project\n')
    const files = yield* projectActivationFiles(dirname(dirname(path)))
    const refused = yield* Effect.result(agree(journal, staffed.state, files))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('role:x was removed')
    // Direction v2 drops the removed role; v1 is superseded, so activation now succeeds.
    const v1 = acceptedDirection.state.proposals.get(v1Key)?.phase
    if (v1?._tag !== 'Accepted') throw new Error('Missing accepted direction v1')
    const previous = { _tag: 'Version' as const, version: {
      kind: 'Direction' as const, name: String(v1Value.name), number: v1.number,
    } }
    const draftV2 = yield* cliProposal(journal, staffed.state, {
      line: 'Proposal', key: v2Key, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous, value: direction },
    })
    const submitV2 = yield* cliProposal(journal, draftV2.state, {
      line: 'Proposal', key: v2Key, move: 'submit', input: { value: direction, risk: { _tag: 'None' } },
    })
    const v2 = yield* accepts(journal, submitV2.state, v2Key)
    const activating = yield* agree(journal, v2.state, files)
    expect(activating.state.phase._tag).toBe('Activating')
  }))),
), 30_000)

test('a direction naming an unknown role is InvalidInput, not WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const ghost = Schema.decodeUnknownSync(Direction)({
      ...direction,
      ...stagesAndRelations(direction, [{ name: 'Write', role: RoleKey.make('role:ghost') }]),
    })
    const refused = yield* Effect.result(cliProposal(journal, created.state, {
      line: 'Proposal', key: ProposalKey.make('proposal:ghost-direction'), move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: ghost },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('role:ghost')
  }))),
), 30_000)

test('a work role is added by an accepted proposal and needs staffing before a task uses it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    // Opening supplies only the two project roles and a host for them.
    expect(rolesOf(created.state).map(({ key }) => String(key))).toEqual(['role:host', 'role:pipeline'])
    const active = yield* startWork(journal, yield* activateTasks(journal, created.state))
    const live = yield* startFixtureSession(journal, active.state)

    const proposedRole = yield* proposeRole(journal, live.state, ProposalKey.make('proposal:writer'))
    const added = roleOf(proposedRole.state.roles, roleKey)
    expect(added).toMatchObject({ name: 'Writer', key: roleKey })
    expect(String(responsibilityOf(proposedRole.state, roleKey)?.value.summary.lead)).toBe('Write results')
    const prior = [...proposedRole.state.proposals.values()].findLast(({ phase, subject }) =>
      phase._tag === 'Accepted' && subject.value._tag === 'Direction')
    const previous = prior?.phase._tag === 'Accepted' && prior.subject.value._tag === 'Direction'
      ? { kind: 'Direction' as const, name: prior.subject.value.name, number: prior.phase.number }
      : undefined
    const directed = yield* acceptDirection(journal, proposedRole.state, Schema.decodeUnknownSync(Direction)({
      ...direction,
      ...stagesAndRelations(direction, [
        { name: 'host', role: host.key },
        { name: 'pipeline', role: pipeline.key },
        { name: 'Write', role: roleKey },
      ]),
    }), previous)
    const accepted = { state: directed }

    // A role key that already exists is refused at open, not only at the owner's acceptance.
    const collision = yield* Effect.result(cliProposal(journal, accepted.state, {
      line: 'Proposal', key: ProposalKey.make('proposal:host'), move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newRole },
    }))
    expect(collision).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(accepted.state.proposals.has(ProposalKey.make('proposal:host'))).toBe(false)

    // The new role has no staff: sending a task to it is refused.
    const writer = roleOf(accepted.state.roles, roleKey)!
    const before = yield* Effect.result(send(journal, accepted.state.read, TaskKey.make('task:writer-before'), writer))
    expect(before).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(accepted.state.tasks.has(TaskKey.make('task:writer-before'))).toBe(false)

    // A staffing plan that omits the new role cannot be proposed, so no role is removed.
    const keep = coverAll(accepted.state)
    const missing = { staff: new Map([[staff.key, Schema.decodeUnknownSync(Staff)({ ...staff,
      roles: rolesOf(accepted.state).map(({ key }) => key).filter((key) => key !== roleKey) })]]) }
    const refusedPlan = yield* Effect.result(proposeStaffing(journal, accepted.state,
      { ...missing, subscriptions: keep.subscriptions }, ProposalKey.make('proposal:drop-writer')))
    expect(refusedPlan).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(accepted.state.roles.work.has(roleKey)).toBe(true)

    const staffed = yield* acceptStaffing(journal, accepted.state, coverAll(accepted.state))
    const sent = yield* send(journal, staffed.read, TaskKey.make('task:writer-after'), writer)
    expect(taskRole(sent.state.tasks.get(TaskKey.make('task:writer-after'))!)).toBe(roleKey)
    // Adding the role and the staffing changed no other role.
    expect(rolesOf(staffed).map(({ key }) => String(key))).toEqual(['role:host', 'role:pipeline', 'role:writer'])

    // The new role is edited by a Responsibility proposal and stays in the map.
    const responsibility = { _tag: 'Responsibility' as const, role: roleKey, icon: 'https://example.test/roles/writer.svg',
      summary: { lead: 'Write clearer results', points: ['The role owns its output.'] },
      introduction: 'Read the brief and the direction.', duties: ['Write the assigned result.'] }
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:writer-responsibility') } as const
    const drafted = yield* cliProposal(journal, sent.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: responsibility,
    } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: responsibility, risk: { _tag: 'None' } } })
    const proposal = submitted.state.proposals.get(line.key)
    if (!proposal) throw new Error('Missing responsibility proposal')
    const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { facts: evidence('Holds', 'Responsibility') } },
      { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
    const edited = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    expect(Number(responsibilityOf(edited.state, roleKey)?.number)).toBe(2)
    expect(responsibilityOf(edited.state, roleKey)?.value.summary).toMatchObject({
      lead: 'Write clearer results', points: ['The role owns its output.'],
    })
    expect(rolesOf(edited.state).map(({ key }) => String(key))).toEqual(['role:host', 'role:pipeline', 'role:writer'])
  }))),
), 30_000)
