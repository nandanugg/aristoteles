import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { acceptStaffing, cliProposal, direction, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { cancelSession, readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { Direction, hostRole, staffOfSession, staffingVersion, staffedIn, subagentCapacity, Address, ProposalKey, Rationale, Staff, StaffSessionKey, TaskKey, TokenCount, refuse, type Of, type Project } from '../../core/schema/project.ts'
import { create, host, open, pipeline, session, staff, subscription, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks, boundHost, send } from '../../src/store/task.probe.ts'
import { initialStaffing, maker, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { staffSessionOperations, type Sessions } from './staff-session.ts'
import { threadNotStoppedRefusal, threadStartedUnrecordedRefusal } from '../words/project.ts'

const pane = { _tag: 'Pane', id: Address.Pane.make('%7') } as const
const missing = refuse('Unavailable', Rationale.make('Provider has not confirmed the stop.'))

test('concurrent launches use one lifetime, and unknown observations leave it live', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const launched: Of<typeof StaffSessionKey>[] = []
    let observed: 'Unknown' | 'Ended' = 'Unknown'
    const provider: Sessions = {
      stop: () => Effect.void,
      reconcile: () => Effect.void,
      launch: (_staff, key) => Effect.sync(() => { launched.push(key); return pane }),
      observe: () => Effect.sync(() => observed),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.void,
    }
    const first = staffSessionOperations(dirname(dirname(path)), journal, provider)
    const other = staffSessionOperations(dirname(dirname(path)), journal, provider)
    const key = StaffSessionKey.make('session:actual')
    const second = StaffSessionKey.make('session:duplicate')
    const outcomes = yield* Effect.all([
      Effect.result(first.launch(staff.key, key, staffedIn(project))),
      Effect.result(other.launch(staff.key, second, staffedIn(project))),
    ], { concurrency: 'unbounded' })
    expect(outcomes.map(({ _tag }) => _tag).sort()).toEqual(['Failure', 'Success'])
    expect(launched).toHaveLength(1)
    const address = launched[0]!
    expect(yield* first.observe(address)).toBeNull()
    expect((yield* readOpenProject(journal)).sessions.get(address)?._tag).toBe('Live')
    observed = 'Ended'
    yield* first.observe(address)
    expect((yield* readOpenProject(journal)).sessions.get(address)?._tag).toBe('Ended')
  }))),
))

test('an observation reads usage automatically, and an explicit total wins as the override', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const key = StaffSessionKey.make('session:auto')
    const other = StaffSessionKey.make('session:override')
    let fact: 'Running' | 'Paused' | 'Ended' = 'Running'
    const read: Of<typeof StaffSessionKey>[] = []
    const operations = staffSessionOperations(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      launch: () => Effect.sync(() => { fact = 'Running'; return pane }),
      stop: () => Effect.sync(() => { fact = 'Ended' }),
      observe: () => Effect.sync(() => fact),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.void,
    }, undefined, (session, _project, startedAt) => {
      expect(typeof startedAt).toBe('number')
      read.push(session.key)
      return { _tag: 'Reported', tokens: TokenCount.make(4321) }
    })
    yield* operations.launch(staff.key, key, staffedIn(project))
    fact = 'Paused'
    const paused = yield* operations.observe(key)
    expect(paused?.state.sessions.get(key)).toMatchObject({ _tag: 'Paused', usage: { _tag: 'Reported', tokens: 4321 } })
    fact = 'Ended'
    const ended = yield* operations.observe(key)
    expect(ended?.state.sessions.get(key)).toMatchObject({ _tag: 'Ended', usage: { _tag: 'Reported', tokens: 4321 } })
    expect(read).toEqual([key, key])
    fact = 'Running'
    yield* operations.launch(staff.key, other, staffedIn(project))
    fact = 'Ended'
    yield* operations.end(other)
    const overridden = yield* operations.recordUsage(other, TokenCount.make(1200))
    expect(overridden?.state.sessions.get(other)).toMatchObject({ _tag: 'Ended', usage: { _tag: 'Reported', tokens: 1200 } })
    expect(read).toEqual([key, key, other])
  }))),
))

test('a failed spawn keeps its reservation until retirement is confirmed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const failed = StaffSessionKey.make('session:failed')
    const replacement = StaffSessionKey.make('session:replacement')
    let canStop = false
    const provider: Sessions = {
      stop: () => canStop ? Effect.void : Effect.fail(missing),
      reconcile: () => Effect.void,
      launch: (_staff, key) => Effect.gen(function* () {
        expect((yield* readOpenProject(journal)).sessions.get(key)?._tag).toBe('Starting')
        if (key === failed) return yield* Effect.fail(missing)
        return pane
      }),
      observe: () => Effect.sync(() => canStop ? 'Ended' : 'Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.void,
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    expect(yield* Effect.result(operations.launch(staff.key, failed, staffedIn(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect((yield* readOpenProject(journal)).sessions.get(failed)?._tag).toBe('Starting')
    expect(yield* Effect.result(operations.launch(staff.key, replacement, staffedIn(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    canStop = true
    yield* operations.launch(staff.key, replacement, staffedIn(project))
    const current = yield* readOpenProject(journal)
    expect(current.sessions.get(failed)?._tag).toBe('Ended')
    expect(current.sessions.get(replacement)?._tag).toBe('Live')
  }))),
))

test('a paused assignment can move only after the owner confirms the old process stopped', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const plan = initialStaffing()
    const [host, other] = [...plan.staff.values()]
    if (!host || !other) throw new Error('Expected two staff assignments')
    const expanded: typeof plan = { ...plan, staff: new Map([
      [host.key, { ...host, roles: [host.roles[0], ...host.roles.slice(1), ...other.roles] }],
    ]) }
    const key = StaffSessionKey.make('session:limited')
    let observation: 'Running' | 'Paused' | 'Ended' = 'Running'
    let stops = 0
    const operations = staffSessionOperations(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      launch: () => Effect.succeed(pane),
      stop: () => Effect.sync(() => { stops += 1 }),
      observe: () => Effect.sync(() => observation),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.void,
    })
    const live = yield* operations.launch(host.key, key, staffedIn(project))
    const adopted = yield* acceptStaffing(journal, live.state, expanded)
    // Review the move while the host can still supply its reviewer.
    expect(yield* Effect.result(acceptStaffing(journal, adopted, plan)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    const draft = ProposalKey.make('proposal:staffing-' + adopted.read)
    const accept = (state: Project) => cliProposal(journal, state, {
      line: 'Proposal', key: draft, move: 'accept', input: {},
    })
    observation = 'Paused'
    const paused = yield* operations.observe(key)
    if (!paused) throw new Error('Expected a Paused observation')
    expect(paused.state.proposals.get(draft)?.phase._tag).toBe('WaitingForOwner')
    expect(yield* Effect.result(accept(paused.state)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
    expect(yield* Effect.result(operations.end(key)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect((yield* readOpenProject(journal)).sessions.get(key)?._tag).toBe('Paused')
    observation = 'Ended'
    const ended = yield* operations.end(key)
    if (!ended) throw new Error('Expected a confirmed stop')
    expect(ended.state.sessions.get(key)?._tag).toBe('Ended')
    expect(stops).toBe(2)
    const changed = yield* accept(ended.state)
    expect(staffingVersion(changed.state)).toBeDefined()
  }))),
))

test('the live adapter serializes child starts across roles assigned to one staff', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const staffed = yield* sharedStaffing(journal)
    const project = yield* activateTasks(journal, staffed)
    let started = 0
    const provider: Sessions = {
      stop: () => Effect.void,
      reconcile: () => Effect.void,
      launch: () => Effect.succeed(pane),
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.sync(() => { started += 1 }),
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    const key = boundHost
    const host = { _tag: 'Task', key: TaskKey.make('task:host') } as const
    const pipeline = { _tag: 'Task', key: TaskKey.make('task:pipeline') } as const
    yield* send(journal, (yield* readOpenProject(journal)).read, host.key, hostRole(project))
    yield* send(journal, (yield* readOpenProject(journal)).read, pipeline.key, project.roles.pipeline)
    const outcomes = yield* Effect.all([
      Effect.result(operations.child(key, host.key, 'Work', staffedIn(project))),
      Effect.result(operations.child(key, pipeline.key, 'Work', staffedIn(project))),
    ], { concurrency: 'unbounded' })
    expect(outcomes.map(({ _tag }) => _tag).sort()).toEqual(['Failure', 'Success'])
    expect(started).toBe(1)
  }))),
))

test('a child launched against a replaced plan is reconciled and can try again on the new basis', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const staffed = yield* sharedStaffing(journal)
    const project = yield* activateTasks(journal, staffed)
    let pending = false
    let replace = true
    let stopped = 0
    const task = { _tag: 'Task', key: TaskKey.make('task:stale-child') } as const
    const provider: Sessions = {
      stop: () => Effect.void,
      reconcile: (current) => Effect.sync(() => {
        if (pending && current.tasks.get(task.key)?.phase._tag !== 'Working') {
          stopped += 1
          pending = false
        }
      }),
      launch: () => Effect.succeed(pane),
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.gen(function* () {
        pending = true
        if (replace) {
          replace = false
          const current = yield* readOpenProject(journal)
          yield* acceptStaffing(journal, current, initialStaffing(1))
        }
      }),
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    const key = boundHost
    yield* send(journal, (yield* readOpenProject(journal)).read, task.key)
    expect(yield* Effect.result(operations.child(key, task.key, 'Work', staffedIn(project))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    expect(stopped).toBe(1)
    const current = yield* readOpenProject(journal)
    expect(current.tasks.get(task.key)?.phase._tag).toBe('Sent')
    yield* operations.child(key, task.key, 'Work', staffedIn(current))
    expect((yield* readOpenProject(journal)).tasks.get(task.key)?.phase._tag).toBe('Working')
    expect(stopped).toBe(1)
  }))),
))


test('a thread acknowledged after its Starting session changed reports the link', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const key = StaffSessionKey.make('session:' + 'a'.repeat(32))
    const provider: Sessions = {
      reconcile: () => Effect.void,
      launch: (_staff, launchKey) => Effect.gen(function* () {
        const current = yield* readOpenProject(journal)
        yield* cancelSession(journal, current, launchKey)
        return { _tag: 'Thread', thread: Address.Thread.make('thread-1'),
          environment: Address.Environment.make('environment-1') } as const
      }),
      stop: () => Effect.void,
      observe: () => Effect.succeed('Ended'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.void,
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider, undefined, undefined, {
      notStopped: threadNotStoppedRefusal, unrecorded: threadStartedUnrecordedRefusal,
    })
    const failed = yield* Effect.result(operations.launch(staff.key, key, staffedIn(project)))
    expect(failed).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    if (failed._tag === 'Failure') expect(failed.failure.why)
      .toContain('https://app.t3.codes/threads/environment-1/thread-1')
  }))),
))

const twoSlotHostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff,
  roles: [host.key],
  subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
})
const noSubagentMakerStaff = Schema.decodeUnknownSync(Staff)({
  ...staff,
  key: 'staff:capacity-queue',
  roles: [maker.key],
  subagents: { _tag: 'None' },
})
const oneSlotPipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff,
  key: 'staff:capacity-pipeline',
  roles: [pipeline.key],
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
})

const readyTwoSlots = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], twoSlotHostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([
      [twoSlotHostStaff.key, twoSlotHostStaff],
      [noSubagentMakerStaff.key, noSubagentMakerStaff],
      [oneSlotPipelineStaff.key, oneSlotPipelineStaff],
    ]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction,
    ...stagesAndRelations(direction, [{ name: 'Write', role: host.key, reviewer: maker.key }]),
  })
  const started = yield* activateTasks(journal, staffed, selected)
  const live = started.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started, live }
})

const capacityTaskKeys = ['cap-a', 'cap-b', 'cap-c'].map((name) => TaskKey.make('task:' + name))

test('startChild refuses a third first work attempt with NoCapacity after two separate first attempts fill a two-slot staff', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* readyTwoSlots(path)
    let state = base
    for (const key of capacityTaskKeys.slice(0, 2)) {
      state = (yield* send(journal, state.read, key, host, maker)).state
      state = (yield* startChild(journal, state, key, live, 'Work')).state
    }
    state = (yield* send(journal, state.read, capacityTaskKeys[2]!, host, maker)).state
    expect(Number(subagentCapacity(state, staffOfSession(state, live)!).usedSubagents)).toBe(2)

    const refused = yield* Effect.result(startChild(journal, state, capacityTaskKeys[2]!, live, 'Work'))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('staffSessionOperations.child refuses a work child with NoCapacity before invoking provider.child when subagent capacity is full', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* readyTwoSlots(path)
    let state = base
    for (const key of capacityTaskKeys.slice(0, 2)) {
      state = (yield* send(journal, state.read, key, host, maker)).state
    }
    let launches = 0
    const provider: Sessions = {
      reconcile: () => Effect.void,
      launch: () => Effect.succeed(null),
      stop: () => Effect.void,
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.sync(() => { launches += 1 }),
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    for (const key of capacityTaskKeys.slice(0, 2)) {
      state = (yield* operations.child(live.key, key, 'Work', staffedIn(state))).state
    }
    state = (yield* send(journal, state.read, capacityTaskKeys[2]!, host, maker)).state
    const before = state.read

    const refused = yield* Effect.result(operations.child(live.key, capacityTaskKeys[2]!, 'Work', staffedIn(state)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
    expect(launches).toBe(2)
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))
