import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { assignProposalReview } from './proposal.ts'
import { readOpenProject } from './staff-session.ts'
import { cliProposal, direction, evidence, majorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { create, host, open, pipeline, role, session, staff, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import {
  activateTasks, draftFor, send,
} from '../../src/store/task.probe.ts'
import { Authority } from './project.ts'
import { syncGuidance } from './project.ts'
import { sessionUpdates } from '../derived/project/session-read.ts'
import { sessionUpdateWords } from '../../adapters/words/project.ts'
import { ownerAuthority } from '../../src/store/question.probe.ts'
import { sendTask } from './task.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import {
  Direction, Name, ProposalKey, ProposalValue, RoleKey, Roles, Staff, TaskKey, TaskDraftWithPartition,
  changeSizeReviewRule, proposalChangeMajor, proposalItem, proposalReviewRules,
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
    input: { findings: evidence('Holds', 'Removed'), risk: majorRisk('A role is removed.') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  return yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
})

test('accepting a role removal publishes the next shared Role guidance version', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const latest = journalGuidance(journal).latest('Role', Name.make(String(makerKey)))
    expect(Number(latest?.version)).toBe(2)
    expect(latest?.value).toMatchObject({ _tag: 'Removed', role: makerKey })
    const events = yield* journal.eventsAfter(active.read)
    const updates = sessionUpdates(removed.state, session, events, active.read)
    expect(updates.map((event) => sessionUpdateWords(removed.state, session, event)).join('\n'))
      .toContain('Removed role maker')
  })))), 30_000)

test('accepting a role removal moves the role to removed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    expect(rolesOf(removed.state).map(({ key }) => String(key))).toEqual(['role:host', 'role:pipeline'])
    expect(roleOf(removed.state.roles, makerKey)).toMatchObject({ key: makerKey, name: 'maker' })
    expect(removed.state.roles.removed.has(makerKey)).toBe(true)
    expect(responsibilityOf(removed.state, makerKey)).toBeUndefined()
  })))), 30_000)

const attemptRemoval = (journal: Journal, project: Project, key: Of<typeof RoleKey>) =>
  Effect.result(cliProposal(journal, project, {
    line: 'Proposal', key: ProposalKey.make('proposal:remove-' + key.slice('role:'.length)), move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: removalValue(key) },
  }))

test('a role removal refuses the Host and Pipeline roles', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    for (const key of [host.key, pipeline.key]) {
      expect(yield* attemptRemoval(journal, active, key))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    }
  })))), 30_000)

test('a role removal refuses a role the project does not have active', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    expect(yield* attemptRemoval(journal, active, RoleKey.make('role:missing')))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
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

const attemptPartition = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>,
  part: (base: { readonly summary: unknown; readonly brief: unknown; readonly stage: Of<typeof Name> }) => unknown,
) => Effect.gen(function* () {
  const { key: _key, ...base } = draftFor(project, key, host, pipeline)
  const input = Schema.decodeUnknownSync(TaskDraftWithPartition)({
    ...base, partition: { why: 'Split.', reviewFit: 'Check both.', parts: [part(base)] },
  })
  return yield* Effect.result(sendTask(journal, key, project.read, input).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) })))
})

test('a new partition part naming a removed stage role is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const refused = yield* attemptPartition(journal, removed.state, TaskKey.make('task:removed-part-role'), (base) => ({
      task: TaskKey.make('task:removed-part'), name: 'Make it', summary: base.summary, brief: base.brief,
      stage: Name.make('Make'), reviewer: pipeline.key, order: { _tag: 'Independent' as const },
      why: 'One part.', labels: [], artifact: { _tag: 'None' as const },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('removed role')
  })))), 30_000)

test('a new partition part with a removed reviewer is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const removed = yield* removeRole(journal, active, makerKey)
    const refused = yield* attemptPartition(journal, removed.state, TaskKey.make('task:removed-part-reviewer'), (base) => ({
      task: TaskKey.make('task:removed-part'), name: 'Make it', summary: base.summary, brief: base.brief,
      stage: base.stage, reviewer: makerKey, order: { _tag: 'Independent' as const },
      why: 'One part.', labels: [], artifact: { _tag: 'None' as const },
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('removed role')
  })))), 30_000)

const removalInFolder = (pathA: string) => Effect.gen(function* () {
  const journal = yield* open(pathA)
  const active = yield* started(journal)
  const folder = dirname(dirname(pathA))
  const journalB = yield* open(join(folder, '.work', 'b'))
  const createdB = yield* create(journalB, [maker], oneMember)
  if (createdB.state.phase._tag !== 'Started') throw new Error('Expected the second project started')
  if (!createdB.state.roles.work.has(makerKey)) throw new Error('Expected maker in the second project')
  const removed = yield* removeRole(journal, active, makerKey)
  const synced = yield* syncGuidance(journalB)
  return { journal, removed, journalB, synced }
})

test('a role removal is folder-wide shared guidance', () =>
  withJournal((pathA) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { synced } = yield* removalInFolder(pathA)
    expect(synced.status).toBe('Synced')
  })))), 30_000)

test('syncing another project applies the folder-wide role removal', () =>
  withJournal((pathA) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journalB } = yield* removalInFolder(pathA)
    const projectB = yield* readOpenProject(journalB)
    expect(projectB.roles.work.has(makerKey)).toBe(false)
    expect(projectB.roles.removed.has(makerKey)).toBe(true)
  })))), 30_000)



test('a removed role can be added back by a new Role proposal with the same key', () =>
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
        input: { findings: evidence('Holds', 'Role'), risk: majorRisk('A role is added.') } },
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

test('a removal proposal item is the Role item', () =>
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
  })))), 30_000)

const removalProposal = (journal: Journal, project: Project, key: Of<typeof ProposalKey>) => Effect.gen(function* () {
  const opened = yield* cliProposal(journal, project, {
    line: 'Proposal', key, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: removalValue(makerKey) },
  })
  const proposal = opened.state.proposals.get(key)
  if (!proposal) throw new Error('Missing removal proposal')
  return proposal
})

test('a role removal is Major', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    const proposal = yield* removalProposal(journal, active, ProposalKey.make('proposal:remove-maker-major'))
    expect(String(proposalChangeMajor(active, journalGuidance(journal).snapshot(), proposal))).toBe('A role is removed.')
  })))), 30_000)

test('a role removal reviews by change size only', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* started(journal)
    yield* removalProposal(journal, active, ProposalKey.make('proposal:remove-maker-review'))
    expect(proposalReviewRules('Removed')).toEqual([changeSizeReviewRule])
  })))), 30_000)

test('the Roles decoder refuses a removed role in the wrong place', () => {
  const base = {
    host: { key: host.key, name: host.name, icon: host.icon },
    pipeline: { key: pipeline.key, name: pipeline.name, icon: pipeline.icon },
    work: [{ key: makerKey, name: maker.name, icon: maker.icon }],
    removed: [],
  }
  expect(() => Schema.decodeUnknownSync(Roles)({ ...base, removed: [{ key: makerKey, name: maker.name, icon: maker.icon }] })).toThrow()
  expect(() => Schema.decodeUnknownSync(Roles)({ ...base, work: [], removed: [{ key: host.key, name: host.name, icon: host.icon }] })).toThrow()
})
