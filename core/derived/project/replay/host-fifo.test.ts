import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../../src/store/task.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, Staff, TaskKey, copyProjectGuidance,
  type LiveSession, type Of, type Project, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { mayAssignTaskReview } from '../../../derived/project/review.ts'
import { hostTaskQueue } from '../../../state/host-review.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const checks = ['hostFifoOrder', 'hostFifoGrouping', 'hostFifoQueueOrder', 'hostFifoSlotRelease'] as const
const reportChecks = ['hostFifoReport', 'hostFifoAttribution'] as const
const modelChecks = [...checks, ...reportChecks] as const
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (check: string, kind: (typeof kinds)[number]) =>
  join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz')

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' } })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const started = yield* activateTasks(journal, staffed, staged)
  const live = started.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started, live }
})

const openRoot = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  send(journal, project.read, key, host, maker)

const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const partition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  const part = (task: Of<typeof TaskKey>) => ({
    task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
    reviewer: draft.reviewer,
    labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1', order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.',
  })
  return {
    ...draft, _tag: 'Partition' as const,
    partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
      parts: parts.map(part) },
  }
}

// The traces describe the dispatcher; each cast maps the model's reviews to real tasks so
// the derived queue and the scheduler's guard can be read back against the same trace.
type Cast = Readonly<{
  project: Project
  keys: ReadonlyMap<number, Of<typeof TaskKey>>
  base: ReadonlyMap<number, Task>
}>

const reviewPhase = (task: Task, review: string): Task['phase'] => {
  if (task.phase._tag !== 'Reviewing') throw new Error('The FIFO cast needs a reviewing task')
  const current = task.phase
  const entry = current.assignment._tag === 'Waiting' ? current.assignment.queuedIn : EventNumber.make(0)
  if (review === 'Waiting') return { ...current, assignment: { _tag: 'Waiting', queuedIn: entry } }
  if (review === 'Running')
    return { ...current, assignment: {
      _tag: 'Assigned', actor: { _tag: 'Session', key: session.key }, queuedIn: entry } }
  return { _tag: 'Done', result: current.result, outcomes: current.outcomes,
    accepted: { _tag: 'Reviewed' } } as unknown as Task['phase']
}

const view = (cast: Cast, review: ReadonlyMap<number, string>): Project => {
  const tasks = new Map(cast.project.tasks)
  for (const [id, key] of cast.keys)
    tasks.set(key, { ...cast.base.get(id)!, phase: reviewPhase(cast.base.get(id)!, String(review.get(id) ?? 'Waiting')) } as Task)
  return copyProjectGuidance(cast.project, { ...cast.project, tasks } as Project)
}

const castOf = (project: Project, keys: ReadonlyMap<number, Of<typeof TaskKey>>): Cast => ({
  project, keys,
  base: new Map([...keys].map(([id, key]) => [id, project.tasks.get(key)!] as const)),
})

const buildCast = (
  check: (typeof checks)[number], journal: Journal, base: Project, live: LiveSession,
) => Effect.gen(function* () {
  if (check === 'hostFifoOrder' || check === 'hostFifoSlotRelease') {
    // Order and slot release: three reviews in three distinct guidance groups, so FIFO
    // applies between them as the model claims. A root reviews the principle, a direct
    // part its direction and a nested part its standard.
    const rootTask = TaskKey.make('task:trace-root')
    const orderParent = TaskKey.make('task:trace-order-parent')
    const directPart = TaskKey.make('task:trace-direct')
    const nestedParent = TaskKey.make('task:trace-nested')
    const nestedPart = TaskKey.make('task:trace-nested-part')
    let state = base
    state = (yield* ownerInput(journal, { read: state.read, ...line(orderParent), move: 'open',
      input: partition([directPart, nestedParent], state, orderParent) })).state
    state = (yield* staffInput(journal, { read: state.read, ...line(nestedParent), move: 'split',
      input: { why: 'Split the stage by meaning.', reviewFit: 'Each part fits one review.',
        parts: [{ task: nestedPart, name: nestedPart, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: maker.key,
          labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1',
          order: { _tag: 'Independent' }, why: 'This part fits one attempt.' }] } })).state
    state = (yield* openRoot(journal, state, rootTask)).state
    expectConsistent(state)
    for (const key of [rootTask, directPart, nestedPart]) state = yield* queued(journal, state, key, live)
    return check === 'hostFifoOrder'
      ? castOf(state, new Map([[1, rootTask], [2, directPart], [3, nestedPart]]))
      : castOf(state, new Map([[1, rootTask], [2, directPart]]))
  }
  // Grouping: two parts of one parent around an unrelated root review.
  const parent = TaskKey.make('task:trace-parent')
  const part1 = TaskKey.make('task:trace-ra1')
  const part2 = TaskKey.make('task:trace-ra2')
  const other = TaskKey.make('task:trace-rb')
  let grouped = (yield* ownerInput(journal, { read: base.read, ...line(parent), move: 'open',
    input: partition([part1, part2], base, parent) })).state
  grouped = yield* queued(journal, grouped, part1, live)
  expectConsistent(grouped)
  grouped = (yield* openRoot(journal, grouped, other)).state
  expectConsistent(grouped)
  grouped = yield* queued(journal, grouped, other, live)
  expectConsistent(grouped)
  grouped = yield* queued(journal, grouped, part2, live)
  expectConsistent(grouped)
  const groupingTasks = new Map([...grouped.tasks].filter(([key]) => [parent, part1, part2, other].includes(key)))
  return {
    ...castOf(grouped, new Map([[1, part1], [2, other], [3, part2]])),
    project: copyProjectGuidance(grouped, { ...grouped, tasks: groupingTasks }),
  }
})

test('the host FIFO witnesses are registered and share a model revision', () => {
  const registered = registeredChecks(resolve(import.meta.dir, '../../../..'))
  for (const check of modelChecks) {
    expect(registered).toContain(check)
    const traces = kinds.map((kind) => readTrace(fixture(check, kind), check, kind))
    expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
    expect(traces.every(({ states }) => states.length > 1)).toBe(true)
  }
})

for (const check of reportChecks) for (const kind of kinds) test(`${check} witness — ${kind}`, () => {
  const trace = readTrace(fixture(check, kind), check, kind)
  const last = record(trace.states.at(-1)!.state)
  const review = last.review as ReadonlyMap<number, string>
  const factOf = last.factOf as ReadonlyMap<number, number>
  const own = [...factOf].every(([id, fact]) => id === fact)
  const done = [...review.values()].filter((state) => state === 'Reviewed').length
  if (kind === 'mutant') {
    // The mutant files the group's fact under the first member or completes one member alone.
    expect(own && (done === 0 || done === review.size)).toBe(false)
  } else {
    expect(own).toBe(true)
    expect(done).toBe(2)
    expect([...factOf.keys()].sort()).toEqual([1, 2])
  }
})

for (const check of checks) for (const kind of kinds) test(`${check} witness — ${kind}`, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const cast = yield* buildCast(check, journal, base, live)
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
      expectConsistent(current)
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
        const task = before.tasks.get(cast.keys.get(id)!)
        if (!task) throw new Error('Missing dispatch task')
        const allowed = mayAssignTaskReview(before, task, live)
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
  })))),
)
