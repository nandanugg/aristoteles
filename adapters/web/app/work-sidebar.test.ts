/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { DateTime, Effect } from 'effect'
import { Authority, submit } from '../../../core/actions/project.ts'
import { startChild } from '../../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../../core/actions/task.ts'
import {
  EventNumber, Name, ReadPosition, TaskKey, isParentTask, taskMembership,
  type Of, type Project, type StoredEvent, type Task,
} from '../../../core/schema/project.ts'
import type { Journal } from '../../../core/services/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../src/store/project.probe.ts'
import {
  activateTasks, draftFor, promptDirection, reportReview, resultInput, reviewAs, taskKey, toWorking,
} from '../../../src/store/task.probe.ts'
import { TICKET_PALETTE, ticketColour } from './ticket-colour.ts'
import { finishedTasks } from './work-sidebar.ts'

const doneRoot = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const working = yield* toWorking(journal, promptDirection)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const queued = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const assigned = yield* startChild(journal, queued.state, taskKey, session, 'Review')
  const finished = yield* reportReview(journal, assigned.state, 'Holds')
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  return { journal, state: finished.state, events }
})

const doneTask = (project: Project): Task => {
  const task = project.tasks.get(taskKey)
  if (!task || task.phase._tag !== 'Done') throw new Error('Expected a Done task fixture')
  return task
}

const doneEvent = (project: Project, events: readonly StoredEvent[]): StoredEvent => {
  const task = doneTask(project)
  const event = events.find((candidate) => candidate.number === task.changedIn)
  if (!event) throw new Error('Expected the Done event in the journal')
  return event
}

const clonedTask = (
  task: Task, key: Of<typeof TaskKey>, name: Of<typeof Name>, changedIn: Of<typeof EventNumber>,
): Task =>
  task.work._tag === 'Leaf'
    ? { ...task, key, name, changedIn }
    : { ...task, key, name, changedIn }

const timedEvent = (event: StoredEvent, number: Of<typeof EventNumber>, at: number): StoredEvent => ({
  ...event, number, at: DateTime.makeUnsafe(at),
})

const finishedFixture = (base: Project, events: readonly StoredEvent[], times: readonly number[]) => {
  const template = doneTask(base)
  const event = doneEvent(base, events)
  const tasks = new Map<Of<typeof TaskKey>, Task>()
  const keys: Of<typeof TaskKey>[] = []
  const generated: StoredEvent[] = []
  times.forEach((time, index) => {
    const key = TaskKey.make(`task:finished-${index}`)
    const number = EventNumber.make(100 + index)
    keys.push(key)
    tasks.set(key, clonedTask(template, key, Name.make(`Finished ${index}`), number))
    generated.push(timedEvent(event, number, time))
  })
  return { project: { ...base, tasks }, events: generated, keys }
}

test('finished tasks are newest first by their Done event time', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, events } = yield* doneRoot(path)
    const fixture = finishedFixture(state, events, [4_000, 1_000, 3_000, 2_000])
    const rows = finishedTasks(fixture.project, fixture.events)
    expect(rows.map(({ key }) => String(key))).toEqual([
      'task:finished-0', 'task:finished-2', 'task:finished-3', 'task:finished-1',
    ])
  })))))

test('finished tasks keep only the newest ten', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, events } = yield* doneRoot(path)
    const times = Array.from({ length: 12 }, (_, index) => 1_700_000_000_000 + index * 60_000)
    const fixture = finishedFixture(state, events, times)
    const rows = finishedTasks(fixture.project, fixture.events)
    expect(rows).toHaveLength(10)
    expect(rows.map(({ key }) => key)).toEqual(fixture.keys.slice(2).reverse())
  })))))

test('a finished task takes its finished time from the event named by changedIn', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, events } = yield* doneRoot(path)
    const task = doneTask(state)
    const at = 1_700_123_456_789
    const changed = events.map((event) =>
      event.number === task.changedIn ? timedEvent(event, event.number, at) : event)
    const [row] = finishedTasks(state, changed)
    expect(row?.finishedAt).toBe(at)
  })))))

const partLine = (key: Of<typeof TaskKey>) => ({ line: 'Task' as const, key })

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* staffInput(journal, { read: project.read, ...partLine(key), move: 'next', input: {} })).state
      : project
    const reported = yield* staffInput(journal, { ...resultInput(working.read), key })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    return (yield* submit(journal, {
      ...partLine(key), read: reviewer.state.read, move: 'review',
      input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, partLine(key))) }))).state
  })

const withReplacedPart = (
  project: Project, parentKey: Of<typeof TaskKey>, replaced: Of<typeof TaskKey>,
): Project => {
  const parent = project.tasks.get(parentKey)
  if (!parent || !isParentTask(parent)) throw new Error('Expected a parent task fixture')
  const partition = {
    ...parent.work.partition,
    parts: parent.work.partition.parts.filter(({ task }) => task !== replaced),
  }
  const work = { ...parent.work, partition, previous: [...parent.work.previous, replaced] }
  const tasks = new Map(project.tasks)
  tasks.set(parentKey, { ...parent, work })
  return { ...project, tasks }
}

test('a replaced Done part is left out of finished tasks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const { key: _ignored, ...draft } = draftFor(active, parent)
    const part = (task: Of<typeof TaskKey>, name: string) => ({
      task, name,
      summary: { lead: `Complete ${name}.`, points: [`Complete ${name}.`] }, brief: `Complete ${name}.`,
      stage: draft.stage, reviewer: draft.reviewer, labels: [], artifact: { _tag: 'None' as const },
      order: { _tag: 'Independent' as const }, why: 'It fits one attempt.',
    })
    let state = (yield* ownerInput(journal, {
      line: 'Task', key: parent, read: active.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: {
        why: 'Keep the parts in order.', reviewFit: 'Each handoff is reviewable.',
        parts: [part(first, 'First part'), part(second, 'Second part')],
      } },
    })).state
    state = yield* finishPart(journal, state, first)
    state = yield* finishPart(journal, state, second)
    expect(state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(state.tasks.get(second)?.phase._tag).toBe('Done')
    const replaced = withReplacedPart(state, parent, first)
    expect(taskMembership(replaced, replaced.tasks.get(first)!)).toBe('Replaced')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(finishedTasks(replaced, events).map(({ key }) => key)).toEqual([second])
  })))))

test('ticketColour is deterministic for a root task key', () => {
  const key = TaskKey.make('task:alpha')
  expect(ticketColour(key)).toBe('#0b8a6b')
  expect(ticketColour(key)).toBe(ticketColour(TaskKey.make('task:alpha')))
  expect(ticketColour(TaskKey.make('task:beta'))).toBe('#1240e0')
  for (const name of ['task:alpha', 'task:beta', 'task:sample', 'task:export-report']) {
    expect(TICKET_PALETTE).toContain(ticketColour(TaskKey.make(name)))
  }
})
