import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing, cliProposal, evidence } from '../../../../src/store/proposal.probe.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../../src/store/task.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { Authority, recordObserved, submit } from '../../../actions/project.ts'
import { observeSession } from '../../../actions/staff-session.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { assignTaskReview } from '../../../actions/task-review.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ContractText, Direction, EventNumber, ProposalKey, ReadPosition, Staff, StaffSessionKey, TaskKey, staffedIn, taskReviewCriteria,
  type LiveSession, type Project, type StoredEvent, type Task, type Of,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { mayAssignTaskReview } from '../../../derived/project/review.ts'
import { hostQueuePositions, hostQueuePositionsOf, hostTaskQueue, nextHostReview } from '../../../state/host-review.ts'
import { fold } from '../../../state/project.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const check = 'hostFifo'
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (kind: typeof kinds[number]) => join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz')

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: 2 })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: 0 })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: 1 })
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  stages: [1, 2, 3, 4].map((index) => ({ ...promptDirection.stages[0], name: 'Stage ' + index, role: host.key })),
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, staged)
  const started = yield* startWork(journal, active)
  const live = started.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started.state, live }
})

const openRoot = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  send(journal, project.read, key, host, maker)

const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, summary: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const facts = (project: Project, key: Of<typeof TaskKey>, file = key + '.txt') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  const evidence = { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' } as const
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) => criterion._tag === 'Rule'
      ? { _tag: 'Holds', rule: criterion, evidence }
      : criterion._tag === 'Standard' ? { _tag: 'Holds', criterion, evidence }
        : { _tag: 'Holds', criterion: { _tag: 'Direction', name: criterion.name, text: criterion.text }, evidence }),
    findings: [],
  }
}

const reviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession, file?: string) =>
  Effect.gen(function* () {
    const phase = project.tasks.get(key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing assigned review')
    const actor = { _tag: 'Review', session: live, ...line(key), queuedIn: phase.assignment.queuedIn } as const
    return (yield* submit(journal, { read: project.read, ...line(key), move: 'review', input: { facts: facts(project, key, file) } })
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
  })

const queueOf = (journal: Journal, project: Project) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) =>
    hostTaskQueue(project, hostQueuePositions(events)).map(({ key }) => key))

test('the host FIFO witnesses are registered and share a model revision', () => {
  expect(registeredChecks(resolve(import.meta.dir, '../../../..'))).toContain(check)
  const traces = kinds.map((kind) => readTrace(fixture(kind), check, kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

test('a ready review cannot jump an earlier ready review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* openRoot(journal, project, first)).state
    state = (yield* openRoot(journal, state, second)).state
    state = yield* queued(journal, state, first, live)
    state = yield* queued(journal, state, second, live)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(hostTaskQueue(state, hostQueuePositions(events)).map(({ key }) => key)).toEqual([first, second])
    expect(nextHostReview(state, hostQueuePositions(events))?.key).toBe(first)
    const refused = yield* Effect.result(assignTaskReview(journal, state, second, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('host queue')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    // A journal record that bypasses the scheduler still meets the fold's own FIFO rule.
    const forced = yield* Effect.result(recordObserved(journal, { _tag: 'Session', key: live.key }, state.read, {
      line: 'Task', key: second, from: 'Reviewing', move: 'assign', input: { staffedIn: staffedIn(state) },
    }))
    expect(forced).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(forced)) expect(String(forced.failure.why)).toContain('host queue')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    state = (yield* assignTaskReview(journal, state, first, live)).state
    expect(state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    const after = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(nextHostReview(state, hostQueuePositions(after))?.key).toBe(second)
    state = (yield* assignTaskReview(journal, state, second, live)).state
    expect(state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))).toEqual(state)
  })))),
)

test('an unready parent does not hold a slot and takes priority once ready', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const sa = TaskKey.make('task:sa')
    const ra1 = TaskKey.make('task:ra1')
    const ra2 = TaskKey.make('task:ra2')
    const ra3 = TaskKey.make('task:ra3')
    const rb = TaskKey.make('task:rb')
    const rc = TaskKey.make('task:rc')
    const part = (task: Of<typeof TaskKey>) => ({
      task, name: task, goal: 'Complete the part.',
      role: host.key, dependency: { _tag: 'Serial', dependsOn: [] }, why: 'This part fits one attempt.',
    })
    const { key: ignored, ...draft } = draftFor(base, sa, host, maker)
    let state = (yield* ownerInput(journal, { read: base.read, ...line(sa), move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [part(ra1), part(ra2), part(ra3)] },
    } })).state
    expect(state.tasks.get(sa)?.phase._tag).toBe('Split')
    expect([ra1, ra2, ra3].map((key) => state.tasks.get(key)?.phase._tag)).toEqual(['Sent', 'Sent', 'Sent'])
    state = yield* queued(journal, state, ra1, live)
    state = (yield* openRoot(journal, state, rb)).state
    state = yield* queued(journal, state, rb, live)
    state = (yield* openRoot(journal, state, rc)).state
    state = yield* queued(journal, state, rc, live)
    expect(yield* queueOf(journal, state)).toEqual([sa, ra1, rb, rc])
    state = (yield* assignTaskReview(journal, state, ra1, live)).state
    expect(yield* queueOf(journal, state)).toEqual([sa, rb, rc])
    // Sa is not ready, so Rb uses the second host slot.
    state = (yield* assignTaskReview(journal, state, rb, live)).state
    expect(yield* queueOf(journal, state)).toEqual([sa, rc])
    state = yield* reviewed(journal, state, ra1, live)
    expect(state.tasks.get(sa)?.phase._tag).toBe('Split')
    for (const key of [ra2, ra3] as const) {
      state = yield* queued(journal, state, key, live)
      if (key === ra2) {
        const events = yield* journal.eventsAfter(ReadPosition.make(0))
        expect(nextHostReview(state, hostQueuePositionsOf(state))?.key).toBe(
          nextHostReview(state, hostQueuePositions(events))?.key)
        expect(nextHostReview(state, hostQueuePositionsOf(state))?.key).toBe(ra2)
      }
      state = (yield* assignTaskReview(journal, state, key, live)).state
      state = yield* reviewed(journal, state, key, live)
    }
    expect(state.tasks.get(sa)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(nextHostReview(state, hostQueuePositions(events))?.key).toBe(sa)
    const raced = yield* Effect.result(assignTaskReview(journal, state, rc, live))
    expect(raced).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    state = (yield* assignTaskReview(journal, state, sa, live)).state
    expect(state.tasks.get(sa)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))).toEqual(state)
  })))),
)

const ids = { 1: TaskKey.make('task:ra1'), 2: TaskKey.make('task:ra2'), 3: TaskKey.make('task:ra3'), 4: TaskKey.make('task:rb'), 5: TaskKey.make('task:sa') } as const
type Id = keyof typeof ids
const entries = new Map<number, Of<typeof EventNumber>>([[1, EventNumber.make(1)], [4, EventNumber.make(2)], [2, EventNumber.make(3)], [3, EventNumber.make(4)]])

const parentFixture = (journal: Journal, base: Project) =>
  Effect.gen(function* () {
    const part = (task: Of<typeof TaskKey>) => ({
      task, name: task, goal: 'Complete the part.',
      role: host.key, dependency: { _tag: 'Serial', dependsOn: [] } as const, why: 'This part fits one attempt.',
    })
    const { key: ignored, ...draft } = draftFor(base, ids[5], host, maker)
    return (yield* ownerInput(journal, { read: base.read, ...line(ids[5]), move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [part(ids[1]), part(ids[2]), part(ids[3])] },
    } })).state
  })

const eventsAt = (arrived: readonly number[]): readonly StoredEvent[] =>
  [...entries.entries()].flatMap(([id, number]) => arrived.includes(id)
    ? [{ line: 'Task' as const, key: ids[id as Id], from: 'ReadyToReview' as const, move: 'next' as const, number }]
    : []) as unknown as readonly StoredEvent[]

test('the host FIFO traces replay the derived queue and its dispatch guard', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    let state = yield* parentFixture(journal, base)
    const sentLeaf = state.tasks.get(ids[2])!
    const splitParent = state.tasks.get(ids[5])!
    state = yield* queued(journal, state, ids[1], live)
    const waitingLeaf = state.tasks.get(ids[1])!
    state = (yield* assignTaskReview(journal, state, ids[1], live)).state
    const assignedLeaf = state.tasks.get(ids[1])!
    state = yield* reviewed(journal, state, ids[1], live)
    const doneLeaf = state.tasks.get(ids[1])!
    for (const key of [ids[2], ids[3]] as const) {
      state = yield* queued(journal, state, key, live)
      state = (yield* assignTaskReview(journal, state, key, live)).state
      state = yield* reviewed(journal, state, key, live)
    }
    const waitingParent = state.tasks.get(ids[5])!
    state = (yield* assignTaskReview(journal, state, ids[5], live)).state
    const assignedParent = state.tasks.get(ids[5])!
    state = yield* reviewed(journal, state, ids[5], live, 'task:ra1.txt')
    const doneParent = state.tasks.get(ids[5])!
    state = (yield* openRoot(journal, state, ids[4])).state
    state = yield* queued(journal, state, ids[4], live)
    const baseProject = state
    const withPhase = (id: Id, phase: Task['phase']): Task => ({
      ...baseProject.tasks.get(ids[id])!, changedIn: entries.get(id) ?? EventNumber.make(90), phase,
    } as Task)
    const phaseFor = (id: Id, review: string, arrived: readonly number[], partsDone: boolean): Task => {
      if (id === 5) {
        if (review === 'Done') return withPhase(id, doneParent.phase)
        if (review === 'Running') return withPhase(id, assignedParent.phase)
        return withPhase(id, partsDone ? waitingParent.phase : splitParent.phase)
      }
      if (review === 'Done') return withPhase(id, doneLeaf.phase)
      if (review === 'Running') return withPhase(id, assignedLeaf.phase)
      return withPhase(id, arrived.includes(id) ? waitingLeaf.phase : sentLeaf.phase)
    }
    const fixtureFor = (modeled: Readonly<Record<string, Plain>>) => {
      const arrived = modeled.arrived as readonly number[]
      const review = modeled.review as ReadonlyMap<number, string>
      const partsDone = [1, 2, 3].every((id) => review.get(id) === 'Done')
      const tasks = new Map(baseProject.tasks)
      for (const id of [1, 2, 3, 4, 5] as const)
        tasks.set(ids[id], phaseFor(id, String(review.get(id) ?? 'Waiting'), arrived, partsDone))
      const events = eventsAt(arrived)
      return {
        project: { ...baseProject, tasks } as Project, events,
        positions: hostQueuePositions(events), arrived, review,
      }
    }
    for (const kind of kinds) {
      const trace = readTrace(fixture(kind), check, kind)
      let previousModeled = record(trace.states[0]!.state)
      let previousStarted: readonly number[] = previousModeled.started as readonly number[]
      let guardedFault = false
      for (const step of trace.states.slice(1)) {
        const modeled = record(step.state)
        const current = fixtureFor(modeled)
        const queue = (modeled.queue as readonly number[]).map((id) => ids[id as Id])
        const derived = hostTaskQueue(current.project, current.positions).map(({ key }) => key)
          .filter((key) => key !== ids[5] || current.arrived.includes(5))
        if (current.arrived.includes(5)) {
          if (kind === 'mutant' && JSON.stringify(derived) !== JSON.stringify(queue)) {
            guardedFault = true
            break
          }
          expect(derived).toEqual(queue)
        }
        const started = modeled.started as readonly number[]
        if (step.action === 'dispatch') {
          const id = integer(picked(step.picks.id)) as Id
          const before = fixtureFor(previousModeled)
          const target = before.project.tasks.get(ids[id])
          if (!target) throw new Error('Missing dispatch target')
          const allowed = mayAssignTaskReview(before.project, before.events, target, live)
          const grew = started.length > previousStarted.length
          if (Result.isSuccess(allowed) !== grew) {
            expect(kind).toBe('mutant')
            guardedFault = true
            break
          }
        }
        previousStarted = started
        previousModeled = modeled
      }
      if (kind === 'mutant') expect(guardedFault).toBe(true)
    }
  })))),
)

test('a nested host group keeps its place after its intermediate parent becomes ready', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* ready(path)
    const rootKey = TaskKey.make('task:priority-root')
    const branch = TaskKey.make('task:priority-branch')
    const absent = TaskKey.make('task:priority-absent')
    const piece = TaskKey.make('task:priority-piece')
    const other = TaskKey.make('task:priority-other')
    const part = (task: Of<typeof TaskKey>) => ({
      task, name: task, goal: 'Complete the part.',
      role: host.key, dependency: { _tag: 'Serial' as const, dependsOn: [] }, why: 'This part fits one attempt.',
    })
    const { key: ignored, ...draft } = draftFor(project, rootKey, host, maker)
    const opened = (yield* ownerInput(journal, { read: project.read, ...line(rootKey), move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [part(branch), part(absent)] },
    } })).state
    const root = opened.tasks.get(rootKey)!
    const branchTask = opened.tasks.get(branch)!
    const leaf = { ...branchTask, key: piece }
    const positions = new Map<Of<typeof TaskKey>, Of<typeof EventNumber>>([
      [piece, EventNumber.make(10)], [other, EventNumber.make(20)],
    ])
    const waiting = (queuedIn: number) => ({ _tag: 'Reviewing' as const, assignment: { _tag: 'Waiting' as const, queuedIn: EventNumber.make(queuedIn) } })
    const inner = {
      ...branchTask, phase: { _tag: 'Split' as const, feedback: { _tag: 'None' as const } },
      work: { _tag: 'Parent' as const, previous: [], acceptedIn: EventNumber.make(8),
        partition: { why: 'Place the piece.', reviewFit: 'One review.', parts: [part(piece)] } },
    }
    const projectWith = (branchTaskValue: Task, pieceTask: Task): Project => ({
      ...opened,
      tasks: new Map<Of<typeof TaskKey>, Task>([
        [rootKey, root], [branch, branchTaskValue], [piece, { ...pieceTask, key: piece } as unknown as Task],
        [other, { ...leaf, key: other, phase: waiting(20) } as unknown as Task],
      ]),
    })
    // The intermediate parent is still split: its group holds the earliest part's place.
    expect(hostTaskQueue(projectWith(inner as unknown as Task,
      { ...leaf, phase: waiting(10) } as unknown as Task), positions).map(({ key }) => key))
      .toEqual([rootKey, branch, piece, other])
    // Once the intermediate parent is ready, its group keeps the earliest part's place
    // instead of moving to the intermediate parent's own entry. The outer group inherits
    // that place, so the nested pair stays ahead of the later root.
    positions.set(branch, EventNumber.make(50))
    expect(hostTaskQueue(projectWith({ ...inner, phase: waiting(50) } as unknown as Task,
      { ...leaf, phase: { _tag: 'Done' } } as unknown as Task), positions).map(({ key }) => key))
      .toEqual([rootKey, branch, other])
  })))))

test('a released review returns at its original queue entry', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* openRoot(journal, project, first)).state
    state = (yield* openRoot(journal, state, second)).state
    state = yield* queued(journal, state, first, live)
    state = yield* queued(journal, state, second, live)
    const entry = state.tasks.get(first)?.phase
    if (entry?._tag !== 'Reviewing' || entry.assignment._tag !== 'Waiting') throw new Error('Missing first queue entry')
    state = (yield* assignTaskReview(journal, state, first, live)).state
    state = (yield* observeSession(journal, state, live.key, 'Ended')).state
    expect(state.tasks.get(first)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: entry.assignment.queuedIn },
    })
    const replacement = { ...session, key: StaffSessionKey.make('session:replacement') }
    state = (yield* startSession(journal, state, {
      key: replacement.key, staff: hostStaff.key, pane: replacement.pane, staffedIn: state.staffing._tag === 'StaffingAccepted'
        ? state.staffing.version.acceptedIn : state.openedIn,
    })).state
    const current = state.sessions.get(replacement.key)
    if (current?._tag !== 'Live') throw new Error('Missing replacement host session')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(nextHostReview(state, hostQueuePositions(events))?.key).toBe(first)
    const refused = yield* Effect.result(assignTaskReview(journal, state, second, current))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    state = (yield* assignTaskReview(journal, state, first, current)).state
    expect(state.tasks.get(first)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor: { key: replacement.key } },
    })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))).toEqual(state)
  })))),
)

const fifoPart = (task: Of<typeof TaskKey>) => ({
  task, name: task, goal: 'Complete the part.',
  role: host.key, dependency: { _tag: 'Serial' as const, dependsOn: [] }, why: 'This part fits one attempt.',
})
const contractLine = (key: string) => ({ line: 'Proposal', key: ProposalKey.make(key) } as const)
const contractValue = (text: string) => ({
  _tag: 'Contract' as const, promises: [ContractText.make(text)], basis: { _tag: 'None' as const },
})
const draftContract = (journal: Journal, project: Project, line: ReturnType<typeof contractLine>,
  parent: Of<typeof TaskKey>, live: LiveSession, text: string) => cliProposal(journal, project, {
  ...line, move: 'open',
  input: { subject: { _tag: 'Contract', parent }, previous: { _tag: 'None' }, value: contractValue(text) },
}, { _tag: 'Staff', session: live })
const submitContract = (journal: Journal, project: Project, line: ReturnType<typeof contractLine>, text: string, live: LiveSession) =>
  cliProposal(journal, project, { ...line, move: 'submit', input: { value: contractValue(text) } }, { _tag: 'Staff', session: live })

test('an earlier contract review blocks a later task review in the shared host FIFO', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-contract-parent')
    const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
    const opened = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [fifoPart(TaskKey.make('task:fifo-c1')), fifoPart(TaskKey.make('task:fifo-c2'))] },
    } })).state
    const contract = contractLine('proposal:fifo-contract-first')
    const drafted = yield* draftContract(journal, opened, contract, parent, live, 'The first part supplies the second.')
    const submitted = yield* submitContract(journal, drafted.state, contract, 'The first part supplies the second.', live)
    const record = submitted.state.proposals.get(contract.key)
    if (!record) throw new Error('Missing contract proposal')
    const task = TaskKey.make('task:fifo-later-root')
    let state = (yield* openRoot(journal, submitted.state, task)).state
    state = yield* queued(journal, state, task, live)
    const refused = yield* Effect.result(assignTaskReview(journal, state, task, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('host queue')
    const assigned = yield* assignProposalReview(journal, record, session, state.read)
    const phase = assigned.state.proposals.get(contract.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...contract, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session: live, ...contract, queuedIn: phase.assignment.queuedIn })
    const taskAssigned = yield* assignTaskReview(journal, reviewed.state, task, live)
    expect(taskAssigned.state.tasks.get(task)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('an earlier task review blocks a later contract review in the shared host FIFO', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-contract-parent-later')
    const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
    const opened = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [fifoPart(TaskKey.make('task:fifo-l1')), fifoPart(TaskKey.make('task:fifo-l2'))] },
    } })).state
    const task = TaskKey.make('task:fifo-earlier-root')
    let state = (yield* openRoot(journal, opened, task)).state
    state = yield* queued(journal, state, task, live)
    const contract = contractLine('proposal:fifo-contract-later')
    const drafted = yield* draftContract(journal, state, contract, parent, live, 'The first part supplies the second.')
    const submitted = yield* submitContract(journal, drafted.state, contract, 'The first part supplies the second.', live)
    const record = submitted.state.proposals.get(contract.key)
    if (!record) throw new Error('Missing contract proposal')
    const refused = yield* Effect.result(assignProposalReview(journal, record, session, submitted.state.read))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('host queue')
    const taskAssigned = yield* assignTaskReview(journal, submitted.state, task, live)
    const assigned = yield* assignProposalReview(journal, record, session, taskAssigned.state.read)
    expect(assigned.state.proposals.get(contract.key)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('a contract submission rechecks the parent role’s current authority', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-authority-parent')
    const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
    const opened = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [fifoPart(TaskKey.make('task:fifo-a1')), fifoPart(TaskKey.make('task:fifo-a2'))] },
    } })).state
    const contract = contractLine('proposal:fifo-authority')
    const drafted = yield* draftContract(journal, opened, contract, parent, live, 'The first part supplies the second.')
    const other = StaffSessionKey.make('session:other-contract')
    const started = (yield* startSession(journal, drafted.state, {
      key: other, staff: queueStaff.key, pane: session.pane, staffedIn: staffedIn(drafted.state),
    })).state
    const otherLive = started.sessions.get(other)
    if (otherLive?._tag !== 'Live') throw new Error('Missing the other staff session')
    const refused = yield* Effect.result(submitContract(journal, started, contract,
      'The first part supplies the second.', otherLive))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongActor' } })
    expect(started.proposals.get(contract.key)?.phase._tag).toBe('Drafting')
  })))))
