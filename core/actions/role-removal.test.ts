import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { assignProposalReview } from './proposal.ts'
import { observeSession, readOpenProject, startChild } from './staff-session.ts'
import { acceptStaffing, cliProposal, direction, evidence, majorRisk, proposeStaffing, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { create, host, open, pipeline, role, session, staff, staffInput, startFixtureSession, subscription, withJournal } from '../../src/store/project.probe.ts'
import {
  activateTasks, commandOutcomes, draftFor, reportReview, resultInput, send, taskKey, taskLine,
} from '../../src/store/task.probe.ts'
import { Authority } from './project.ts'
import { syncGuidance } from './project.ts'
import { sessionUpdates } from '../derived/project/session-read.ts'
import { sessionUpdateWords } from '../../adapters/words/project.ts'
import { ownerAuthority } from '../../src/store/question.probe.ts'
import { sendTask } from './task.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import {
  Direction, Name, ProposalKey, ProposalValue, Rationale, RoleKey, Roles, Staff, StaffingPlan, TaskKey, TaskDraftWithPartition,
  changeSizeReviewRule, finishingTasks, projectStaff, proposalChangeMajor, proposalItem, proposalReviewRules,
  responsibilityOf, roleOf, rolesOf, type Of, type Project,
} from '../schema/project.ts'

const maker = role('maker')
const makerKey = maker.key
const oneMember = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key, pipeline.key, makerKey],
  subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key, pipeline.key] },
})
const workDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  standards: [],
  ...stagesAndRelations(direction, [
    { name: 'Write', role: host.key },
    { name: 'Make', role: makerKey },
  ]),
})
const removalValue = (key: Of<typeof RoleKey>, why = 'The work no longer needs this role.') =>
  Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Removed', role: key, why })
const newMaker = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name: 'Maker', icon: 'https://example.test/roles/maker.svg',
  summary: { lead: 'Make the result.', points: ['Makes the assigned result.'] },
  introduction: 'Read the brief and the direction.', duties: ['Make the assigned result.'],
})

const started = (journal: Journal) => Effect.gen(function* () {
  const created = yield* create(journal, [maker], oneMember)
  const active = yield* activateTasks(journal, created.state, workDirection)
  const live = yield* startFixtureSession(journal, active)
  return live.state
})

const removeRole = (
  journal: Journal, project: Project, key: Of<typeof RoleKey>,
  proposalKey = ProposalKey.make('proposal:remove-' + key.slice('role:'.length)),
) => Effect.gen(function* () {
  const value = removalValue(key)
  const line = { line: 'Proposal', key: proposalKey } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(proposalKey)
  if (!proposal) throw new Error('Missing removal proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Removed'), risk: majorRisk('A role is removed.') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  return yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
})

test('accepting a role removal publishes the next shared Role guidance version and moves the role to removed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const events = yield* journal.eventsAfter(active.read)
    const updates = sessionUpdates(removed.state, session, events, active.read)
    const updateWords = updates.map((event) => sessionUpdateWords(removed.state, session, event)).join('\n')
    expect(updateWords).toContain('Removed role maker')
    expect(rolesOf(removed.state).map(({ key }) => String(key))).toEqual(['role:host', 'role:pipeline'])
    expect(roleOf(removed.state.roles, makerKey)).toMatchObject({ key: makerKey, name: 'maker' })
    expect(removed.state.roles.removed.has(makerKey)).toBe(true)
    expect(responsibilityOf(removed.state, makerKey)).toBeUndefined()
    const latest = journalGuidance(journal).latest('Role', Name.make(String(makerKey)))
    expect(Number(latest?.version)).toBe(2)
    expect(latest?.value).toMatchObject({ _tag: 'Removed', role: makerKey })
  })))), 30_000)

test('a role removal refuses Host, Pipeline and a role the project does not have active', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    for (const key of [host.key, pipeline.key, RoleKey.make('role:missing')]) {
      const value = removalValue(key)
      const refused = yield* Effect.result(cliProposal(journal, active, {
        line: 'Proposal', key: ProposalKey.make('proposal:remove-' + key.slice('role:'.length)), move: 'open',
        input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
      }))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    }
  })))), 30_000)

test('a removal is allowed while a work role’s task is running, and the existing task still finishes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const makerRole = roleOf(active.roles, makerKey)!
    const sent = yield* send(journal, active.read, taskKey, makerRole, pipeline)
    const working = yield* staffInput(journal, { read: sent.state.read, ...taskLine, move: 'next', input: {} })
    expect(working.state.tasks.get(taskKey)?.phase._tag).toBe('Working')
    const removed = yield* removeRole(journal, working.state, makerKey)
    expect(removed.state.tasks.get(taskKey)?.phase._tag).toBe('Working')
    expect(finishingTasks(removed.state, makerKey).map(({ key }) => key)).toEqual([taskKey])
    const reported = yield* staffInput(journal, resultInput(removed.state.read))
    const observed = yield* commandOutcomes(journal, reported.state.read)
    const assigned = yield* startChild(journal, observed.state, taskKey, session, 'Review')
    const finished = yield* reportReview(journal, assigned.state, 'Holds')
    expect(finished.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(finishingTasks(finished.state, makerKey)).toEqual([])
  })))), 30_000)

test('a task whose reviewer role is removed still moves and finishes its review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const { key: _key, ...rest } = draftFor(active, taskKey, host, pipeline)
    const draft = { ...rest, reviewer: makerKey }
    const sent = yield* sendTask(journal, taskKey, active.read, draft).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
    const working = yield* staffInput(journal, { read: sent.state.read, ...taskLine, move: 'next', input: {} })
    const removed = yield* removeRole(journal, working.state, makerKey)
    expect(removed.state.tasks.get(taskKey)?.phase._tag).toBe('Working')
    const reported = yield* staffInput(journal, resultInput(removed.state.read))
    const observed = yield* commandOutcomes(journal, reported.state.read)
    const assigned = yield* startChild(journal, observed.state, taskKey, session, 'Review')
    const finished = yield* reportReview(journal, assigned.state, 'Holds')
    expect(finished.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
  })))), 30_000)

test('a new root task to a removed role is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const roleKey = roleOf(removed.state.roles, makerKey)!
    for (const [key, roleChoice] of [[TaskKey.make('task:removed-worker'), roleKey]] as const) {
      const refused = yield* Effect.result(send(journal, removed.state.read, key, roleChoice, pipeline))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
      if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('removed role')
    }
  })))), 30_000)

test('a new root task with a removed reviewer is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const key = TaskKey.make('task:removed-reviewer')
    const { key: _key, ...rest } = draftFor(removed.state, key, host, pipeline)
    const draft = { ...rest, reviewer: makerKey }
    const refused = yield* Effect.result(sendTask(journal, key, removed.state.read, draft).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) })))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('removed role')
  })))), 30_000)

test('a new partition part naming a removed stage role or reviewer is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const key = TaskKey.make('task:removed-partition')
    const { key: _key, ...base } = draftFor(removed.state, key, host, pipeline)
    const part = {
      task: TaskKey.make('task:removed-part'), name: 'Make it', summary: base.summary, brief: base.brief,
      stage: Name.make('Make'), reviewer: pipeline.key, order: { _tag: 'Independent' as const },
      why: 'One part.', labels: [], artifact: { _tag: 'None' as const },
    }
    for (const parts of [[part], [{ ...part, stage: base.stage, reviewer: makerKey }]]) {
      const input = Schema.decodeUnknownSync(TaskDraftWithPartition)({
        ...base, partition: { why: 'Split.', reviewFit: 'Check both.', parts },
      })
      const refused = yield* Effect.result(sendTask(journal, key, removed.state.read, input).pipe(
        Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) })))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
      if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('removed role')
    }
  })))), 30_000)

test('staff keep serving a removed role while its work finishes, and a staffing plan may drop it after', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const makerRole = roleOf(active.roles, makerKey)!
    const sent = yield* send(journal, active.read, taskKey, makerRole, pipeline)
    const working = yield* staffInput(journal, { read: sent.state.read, ...taskLine, move: 'next', input: {} })
    const removed = yield* removeRole(journal, working.state, makerKey)
    // Keeping the removed role on the staff that serves it while work finishes is valid.
    const kept = yield* acceptStaffing(journal, removed.state, {
      staff: new Map([[oneMember.key, Schema.decodeUnknownSync(Staff)({ ...oneMember, why: Rationale.make('Keeps finishing the removed role.') })]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    expect(projectStaff(kept).find((member) => member.roles.includes(makerKey))?.key).toBe(oneMember.key)
    // Dropping it while work remains is refused.
    const dropped = Schema.decodeUnknownSync(Staff)({ ...oneMember, roles: [host.key, pipeline.key],
      subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key, pipeline.key] } })
    const refused = yield* Effect.result(proposeStaffing(journal, kept, {
      staff: new Map([[dropped.key, dropped]]), subscriptions: new Map([[subscription.key, subscription]]),
    }, ProposalKey.make('proposal:drop-while-finishing')))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    // Finish the work, then a staffing plan that drops the removed role is accepted.
    const reported = yield* staffInput(journal, resultInput(kept.read))
    const observed = yield* commandOutcomes(journal, reported.state.read)
    const assigned = yield* startChild(journal, observed.state, taskKey, session, 'Review')
    const finished = yield* reportReview(journal, assigned.state, 'Holds')
    expect(finishingTasks(finished.state, makerKey)).toEqual([])
    const dropKey = ProposalKey.make('proposal:drop-after-finishing')
    const dropLine = { line: 'Proposal', key: dropKey } as const
    const dropPlan = {
      staff: new Map([[dropped.key, dropped]]), subscriptions: new Map([[subscription.key, subscription]]),
    }
    const dropValue = { _tag: 'Staffing' as const, ...Schema.encodeSync(StaffingPlan)(dropPlan) }
    const dropOpened = yield* cliProposal(journal, finished.state, { ...dropLine, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: dropValue,
    } })
    const dropSubmitted = yield* cliProposal(journal, dropOpened.state, { ...dropLine, move: 'submit', input: { value: dropValue } })
    const dropProposal = dropSubmitted.state.proposals.get(dropKey)
    if (!dropProposal) throw new Error('Missing staffing proposal')
    const dropAssigned = yield* assignProposalReview(journal, dropProposal, session, dropSubmitted.state.read)
    const dropReviewed = yield* cliProposal(journal, dropAssigned.state, { ...dropLine, move: 'review',
      input: { facts: evidence('Holds', 'Staffing'), risk: majorRisk('The staffing plan changes.') } },
    { _tag: 'Review', session, ...dropLine, queuedIn: dropProposal.changedIn })
    const dropEnded = yield* observeSession(journal, dropReviewed.state, session.key, 'Ended')
    const after = yield* cliProposal(journal, dropEnded.state, { ...dropLine, move: 'accept', input: {} })
    expect(projectStaff(after.state).some((member) => member.roles.includes(makerKey))).toBe(false)
  })))), 30_000)

test('a removed role is added back by a new Role proposal for the same key', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const key = ProposalKey.make('proposal:maker')
    const line = { line: 'Proposal', key } as const
    const opened = yield* cliProposal(journal, removed.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: newMaker,
    } })
    const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: newMaker } })
    const proposal = submitted.state.proposals.get(key)
    if (!proposal) throw new Error('Missing role proposal')
    const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { facts: evidence('Holds', 'Role'), risk: majorRisk('A role is added.') } },
    { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
    const readded = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    expect(readded.state.roles.work.has(makerKey)).toBe(true)
    expect(readded.state.roles.removed.has(makerKey)).toBe(false)
    expect(roleOf(readded.state.roles, makerKey)).toMatchObject({ key: makerKey, name: 'Maker' })
    expect(responsibilityOf(readded.state, makerKey)?.value.duties.map(String)).toEqual(['Make the assigned result.'])
    expect(Number(journalGuidance(journal).latest('Role', Name.make(String(makerKey)))?.version)).toBe(3)
  })))), 30_000)

test('a role removal is folder-wide shared guidance and removes the role in another project on sync', () =>
  withJournal((pathA) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(pathA)
    const active = yield* started(journal)
    const folder = dirname(dirname(pathA))
    const journalB = yield* open(join(folder, '.work', 'b'))
    const createdB = yield* create(journalB, [maker], oneMember)
    expect(createdB.state.phase._tag).toBe('Started')
    expect(createdB.state.roles.work.has(makerKey)).toBe(true)
    yield* removeRole(journal, active, makerKey)
    const synced = yield* syncGuidance(journalB)
    expect(synced.status).toBe('Synced')
    const projectB = yield* readOpenProject(journalB)
    expect(projectB.roles.work.has(makerKey)).toBe(false)
    expect(projectB.roles.removed.has(makerKey)).toBe(true)
  })))), 30_000)



test('a role added by a Role proposal can be removed and added back by a new Role proposal with the same key', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const solverKey = RoleKey.make('role:solver')
    const solverValue = Schema.decodeUnknownSync(ProposalValue)({
      ...newMaker, name: 'Solver', icon: 'https://example.test/roles/solver.svg',
    })
    const roleKeyProposal = ProposalKey.make('proposal:solver')
    const line = { line: 'Proposal', key: roleKeyProposal } as const
    const addRole = (project: Project, previous: unknown) => Effect.gen(function* () {
      const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
        subject: { _tag: 'Onboarding' }, previous, value: solverValue,
      } })
      const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: solverValue } })
      const proposal = submitted.state.proposals.get(roleKeyProposal)
      if (!proposal) throw new Error('Missing solver role proposal')
      const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
      const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
        input: { facts: evidence('Holds', 'Role'), risk: majorRisk('A role is added.') } },
      { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
      return yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    })
    const added = yield* addRole(active, { _tag: 'None' })
    expect(added.state.roles.work.has(solverKey)).toBe(true)
    const removed = yield* removeRole(journal, added.state, solverKey, ProposalKey.make('proposal:remove-solver'))
    expect(removed.state.roles.removed.has(solverKey)).toBe(true)
    const latest = journalGuidance(journal).latest('Role', Name.make(String(solverKey)))
    const readded = yield* addRole(removed.state, { _tag: 'Version', version: {
      kind: 'Role', name: Name.make(String(solverKey)), number: latest!.version,
    } })
    expect(readded.state.roles.work.has(solverKey)).toBe(true)
    expect(readded.state.roles.removed.has(solverKey)).toBe(false)
    expect(Number(journalGuidance(journal).latest('Role', Name.make(String(solverKey)))?.version)).toBe(3)
  })))), 30_000)

test('a new direction naming a removed role is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const prior = [...removed.state.proposals.values()].findLast(({ phase, subject }) =>
      phase._tag === 'Accepted' && subject.value._tag === 'Direction')
    if (prior?.phase._tag !== 'Accepted' || prior.subject.value._tag !== 'Direction')
      throw new Error('Missing accepted direction')
    const value = Schema.decodeUnknownSync(Direction)({
      ...prior.subject.value,
      ...stagesAndRelations(prior.subject.value, [
        { name: 'Write', role: host.key },
        { name: 'Make', role: makerKey },
      ]),
    })
    const key = ProposalKey.make('proposal:direction-removed-role')
    const refused = yield* Effect.result(cliProposal(journal, removed.state, {
      line: 'Proposal', key, move: 'open', input: {
        subject: { _tag: 'Onboarding' },
        previous: { _tag: 'Version', version: { kind: 'Direction', name: prior.subject.value.name, number: prior.phase.number } },
        value,
      },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('role:maker')
  })))), 30_000)

test('a removal proposal item is the Role item and is Major', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const value = removalValue(makerKey)
    const key = ProposalKey.make('proposal:remove-maker-item')
    const opened = yield* cliProposal(journal, active, {
      line: 'Proposal', key, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
    })
    const proposal = opened.state.proposals.get(key)
    if (!proposal) throw new Error('Missing removal proposal')
    expect(proposalItem(proposal)).toEqual({ kind: 'Role', name: Name.make(String(makerKey)) })
    expect(proposalReviewRules('Removed')).toEqual([changeSizeReviewRule])
    expect(String(proposalChangeMajor(active, journalGuidance(journal).snapshot(), proposal))).toBe('A role is removed.')
  })))), 30_000)

test('Roles keeps active and removed work roles disjoint and out of Host and Pipeline', () => {
  const base = {
    host: { key: host.key, name: host.name, icon: host.icon },
    pipeline: { key: pipeline.key, name: pipeline.name, icon: pipeline.icon },
    work: [{ key: makerKey, name: maker.name, icon: maker.icon }],
    removed: [],
  }
  expect(Schema.decodeUnknownSync(Roles)(base).work.has(makerKey)).toBe(true)
  expect(() => Schema.decodeUnknownSync(Roles)({ ...base, removed: [{ key: makerKey, name: maker.name, icon: maker.icon }] })).toThrow()
  expect(() => Schema.decodeUnknownSync(Roles)({ ...base, work: [], removed: [{ key: host.key, name: host.name, icon: host.icon }] })).toThrow()
})
