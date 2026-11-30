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
  type LiveSession, type Project, type Task, type Of,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { mayAssignTaskReview } from '../../../derived/project/review.ts'
import { hostTaskGroups, hostTaskQueue, nextHostReview } from '../../../state/host-review.ts'
import { fold } from '../../../state/project.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { picked } from './itf.probe.ts'

const checks = ['hostFifoOrder', 'hostFifoGrouping', 'hostFifoSlotRelease'] as const
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (check: typeof checks[number], kind: typeof kinds[number]) =>
  join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz')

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

const partition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  const part = (task: Of<typeof TaskKey>) => ({
    task, name: task, goal: 'Complete the part.',
    role: host.key, dependency: { _tag: 'Parallel', dependsOn: [] } as const, why: 'This part fits one attempt.',
  })
  return {
    ...draft, _tag: 'Partition' as const,
    partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
      parts: parts.map(part) },
  }
}

const queueOf = (journal: Journal, project: Project) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), () => hostTaskQueue(project).map(({ key }) => key))

test('the host FIFO witnesses are registered and share a model revision', () => {
  const registered = registeredChecks(resolve(import.meta.dir, '../../../..'))
  for (const check of checks) {
    expect(registered).toContain(check)
    const traces = kinds.map((kind) => readTrace(fixture(check, kind), check, kind))
    expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
    expect(traces.every(({ states }) => states.length > 1)).toBe(true)
  }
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
    expect(yield* queueOf(journal, state)).toEqual([first, second])
    expect(nextHostReview(state)?.key).toBe(first)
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
    expect(nextHostReview(state)?.key).toBe(second)
    state = (yield* assignTaskReview(journal, state, second, live)).state
    expect(state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))).toEqual(state)
  })))),
)

test('waiting reviews under the same guidance parent queue together', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const sa = TaskKey.make('task:group-parent')
    const ra1 = TaskKey.make('task:group-ra1')
    const ra2 = TaskKey.make('task:group-ra2')
    const rb = TaskKey.make('task:group-rb')
    let state = (yield* ownerInput(journal, { read: base.read, ...line(sa), move: 'open',
      input: partition([ra1, ra2], base, sa) })).state
    state = yield* queued(journal, state, ra1, live)
    state = (yield* openRoot(journal, state, rb)).state
    state = yield* queued(journal, state, rb, live)
    state = yield* queued(journal, state, ra2, live)
    // The parts share their standard, so the second one takes the group's oldest entry
    // and queues ahead of the unrelated review that arrived between them.
    expect(hostTaskGroups(state).map(({ members }) => members.map(({ key }) => key)))
      .toEqual([[ra1, ra2], [rb]])
    expect(yield* queueOf(journal, state)).toEqual([ra1, ra2, rb])
    expect(nextHostReview(state)?.key).toBe(ra1)
    state = (yield* assignTaskReview(journal, state, ra1, live)).state
    // The group keeps its place while it is being reviewed, so its second member is next.
    expect(yield* queueOf(journal, state)).toEqual([ra2, rb])
    const refused = yield* Effect.result(assignTaskReview(journal, state, rb, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    state = (yield* assignTaskReview(journal, state, ra2, live)).state
    // Both parts review at once, so the host has no slot left for the unrelated review.
    const busy = yield* Effect.result(assignTaskReview(journal, state, rb, live))
    expect(busy).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
    state = yield* reviewed(journal, state, ra1, live)
    state = (yield* assignTaskReview(journal, state, rb, live)).state
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))).toEqual(state)
  })))),
)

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
    expect(nextHostReview(state)?.key).toBe(first)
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

// The traces describe the dispatcher; each cast maps the model's reviews to real tasks so
// the derived queue and the scheduler's guard can be read back against the same trace.
type Cast = Readonly<{
  project: Project
  keys: ReadonlyMap<number, Of<typeof TaskKey>>
  base: ReadonlyMap<number, Task>
}>

const reviewPhase = (task: Task, review: string): Task['phase'] => {
  const entry = task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'
    ? task.phase.assignment.queuedIn : EventNumber.make(0)
  if (review === 'Waiting') return { _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: entry } } as unknown as Task['phase']
  if (review === 'Running')
    return { _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor: { _tag: 'Review', session, key: task.key }, queuedIn: entry } } as unknown as Task['phase']
  return { _tag: 'Done' } as unknown as Task['phase']
}

const view = (cast: Cast, review: ReadonlyMap<number, string>): Project => {
  const tasks = new Map(cast.project.tasks)
  for (const [id, key] of cast.keys)
    tasks.set(key, { ...cast.base.get(id)!, phase: reviewPhase(cast.base.get(id)!, String(review.get(id) ?? 'Waiting')) } as Task)
  return { ...cast.project, tasks } as Project
}

const castOf = (project: Project, keys: ReadonlyMap<number, Of<typeof TaskKey>>): Cast => ({
  project, keys,
  base: new Map([...keys].map(([id, key]) => [id, project.tasks.get(key)!] as const)),
})

test('the host FIFO traces replay the derived queue and its dispatch guard', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    // Order and slot release: three and two unrelated root reviews.
    const roots = [1, 2, 3].map((index) => TaskKey.make('task:trace-' + index))
    let state = base
    for (const key of roots) state = (yield* openRoot(journal, state, key)).state
    for (const key of roots) state = yield* queued(journal, state, key, live)
    const orderCast = castOf(state, new Map([[1, roots[0]!], [2, roots[1]!], [3, roots[2]!]]))
    const releaseCast = castOf(state, new Map([[1, roots[0]!], [2, roots[1]!]]))
    // Grouping: two parts of one parent around an unrelated root review.
    const parent = TaskKey.make('task:trace-parent')
    const part1 = TaskKey.make('task:trace-ra1')
    const part2 = TaskKey.make('task:trace-ra2')
    const other = TaskKey.make('task:trace-rb')
    let grouped = (yield* ownerInput(journal, { read: state.read, ...line(parent), move: 'open',
      input: partition([part1, part2], state, parent) })).state
    grouped = yield* queued(journal, grouped, part1, live)
    grouped = (yield* openRoot(journal, grouped, other)).state
    grouped = yield* queued(journal, grouped, other, live)
    grouped = yield* queued(journal, grouped, part2, live)
    const groupingTasks = new Map([...grouped.tasks].filter(([key]) => [parent, part1, part2, other].includes(key)))
    const groupingCast = { ...castOf(grouped, new Map([[1, part1], [2, other], [3, part2]])), project: { ...grouped, tasks: groupingTasks } }
    const casts = { hostFifoOrder: orderCast, hostFifoGrouping: groupingCast, hostFifoSlotRelease: releaseCast }
    for (const check of checks) {
      const cast = casts[check]
      for (const kind of kinds) {
        const trace = readTrace(fixture(check, kind), check, kind)
        let previous = record(trace.states[0]!.state)
        let previousStarted = previous.started as readonly number[]
        let guardedFault = false
        for (const step of trace.states.slice(1)) {
          const modeled = record(step.state)
          const review = modeled.review as ReadonlyMap<number, string>
          // A model whose reviews are all present from init carries no arrival set.
          const arrived = (modeled.arrived as readonly number[] | undefined) ?? [...cast.keys.keys()]
          const current = view(cast, review)
          const waiting = arrived.flatMap((id) => {
            const key = cast.keys.get(id)
            return key ? [key] : []
          })
          const derived = hostTaskQueue(current).map(({ key }) => key).filter((key) => waiting.includes(key))
          const queue = (modeled.queue as readonly number[]).flatMap((id) => {
            const key = cast.keys.get(id)
            return key ? [key] : []
          })
          if (kind === 'mutant' && JSON.stringify(derived) !== JSON.stringify(queue)) {
            guardedFault = true
            break
          }
          expect(derived).toEqual(queue)
          const started = modeled.started as readonly number[]
          if (step.action === 'dispatch') {
            const id = integer(picked(step.picks.id)) as number
            const before = view(cast, previous.review as ReadonlyMap<number, string>)
            const target = before.tasks.get(cast.keys.get(id)!)
            if (!target) throw new Error('Missing dispatch target')
            const allowed = mayAssignTaskReview(before, target, live)
            const grew = started.length > previousStarted.length
            if (Result.isSuccess(allowed) !== grew) {
              expect(kind).toBe('mutant')
              guardedFault = true
              break
            }
          }
          previousStarted = started
          previous = modeled
        }
        if (kind === 'mutant') expect(guardedFault).toBe(true)
      }
    }
  })))),
)

test('the scheduler and the replay derive the same host FIFO on the same journal', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:replay-parent')
    const ra1 = TaskKey.make('task:replay-ra1')
    const ra2 = TaskKey.make('task:replay-ra2')
    const rb = TaskKey.make('task:replay-rb')
    let state = (yield* ownerInput(journal, { read: base.read, ...line(parent), move: 'open',
      input: partition([ra1, ra2], base, parent) })).state
    state = yield* queued(journal, state, ra1, live)
    state = (yield* openRoot(journal, state, rb)).state
    state = yield* queued(journal, state, rb, live)
    state = yield* queued(journal, state, ra2, live)
    state = (yield* assignTaskReview(journal, state, ra1, live)).state
    state = (yield* assignTaskReview(journal, state, ra2, live)).state
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    // The replay folds the journal from its start; the live state is what the scheduler
    // dispatched. Both read the same waiting entries, so both name the same FIFO.
    const replayed = Result.getOrThrow(fold(events))!
    expect(hostTaskQueue(replayed).map(({ key }) => key)).toEqual(hostTaskQueue(state).map(({ key }) => key))
    expect(nextHostReview(replayed)?.key).toBe(nextHostReview(state)?.key)
    // Each assignment in the journal took the head of the queue derived at that prefix.
    const assigned: Of<typeof TaskKey>[] = []
    for (const [index, event] of events.entries()) {
      if (event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'assign') continue
      expect(nextHostReview(Result.getOrThrow(fold(events.slice(0, index)))!)?.key).toBe(event.key)
      assigned.push(event.key)
    }
    // The group's second member took its place ahead of the unrelated review.
    expect(assigned).toEqual([ra1, ra2])
  })))),
)
