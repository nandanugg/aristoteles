import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../src/store/proposal.probe.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../src/store/task.probe.ts'
import { maker } from '../../../src/store/staff-session.probe.ts'
import { observeSession, startChild } from '../../actions/staff-session.ts'
import { recordTaskCommands } from '../../actions/task.ts'
import { AttemptNumber, Direction, Staff, TaskKey, type LiveSession, type Of, type Project } from '../../schema/project.ts'
import { staffWaitWords, staffWaitingWords, waitReasonWords } from '../../../adapters/words/project.ts'
import type { Journal } from '../../services/project.ts'
import { staffWaitReason, waitReason } from './waits.ts'

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: 2 })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: 0 })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: 1 })
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  stages: [1, 2, 3, 4].map((index) => ({ ...promptDirection.stages[0], name: 'Stage ' + index, role: host.key })),
})

// A host with two slots, a hosted maker with none, and a pipeline that reviews for itself.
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

// Send a root task, start it, report, record the owner's command outcomes, and leave it
// waiting for review.
const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, summary: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const part = (task: Of<typeof TaskKey>, order: unknown) => ({
  task, name: task, goal: 'Complete the part.', role: host.key,
  order, why: 'This part fits one attempt.',
})

const partition = (
  project: Project, parent: Of<typeof TaskKey>, parts: readonly ReturnType<typeof part>[],
  reviewer = pipeline,
) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, reviewer)
  return { _tag: 'Partition' as const, ...draft, partition: {
    why: 'Keep the parts in order.', reviewFit: 'Each handoff is reviewable.', parts,
  } }
}

test('admission names the predecessor, the contract, and the replaced part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const parallel = TaskKey.make('task:parallel')
    const project = (yield* ownerInput(journal, {
      ...line(parent), read: active.read, move: 'open',
      input: partition(active, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Serial', after: [first], needs: 'Result' }),
        part(parallel, { _tag: 'Parallel' }),
      ]),
    })).state
    expect(waitReason(project, project.tasks.get(first)!)).toEqual({ _tag: 'Ready' })
    expect(waitReason(project, project.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
    expect(waitReason(project, project.tasks.get(parallel)!)).toEqual({ _tag: 'Contract', parent })
    const replacement = TaskKey.make('task:replacement')
    const replaced = (yield* ownerInput(journal, {
      ...line(parent), read: project.read, move: 'redistribute',
      input: { why: 'Replace the second part.', reviewFit: 'The whole fits one review.', parts: [
        part(first, { _tag: 'Independent' }),
        part(parallel, { _tag: 'Parallel' }),
        part(replacement, { _tag: 'Serial', after: [first], needs: 'Result' }),
      ] },
    })).state
    expect(waitReason(replaced, replaced.tasks.get(second)!)).toEqual({ _tag: 'Replaced' })
  })))),
)

test('the host queue holds a waiting member at its own entry, and the head is ready', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* openRoot(journal, base, first)).state
    state = yield* queued(journal, state, first, live)
    state = (yield* openRoot(journal, state, second)).state
    state = yield* queued(journal, state, second, live)
    // Both roots review under the fixed principles: one group, first at its head.
    const firstPhase = state.tasks.get(first)?.phase
    const secondPhase = state.tasks.get(second)?.phase
    if (firstPhase?._tag !== 'Reviewing' || firstPhase.assignment._tag !== 'Waiting' ||
        secondPhase?._tag !== 'Reviewing' || secondPhase.assignment._tag !== 'Waiting')
      throw new Error('Missing waiting reviews')
    expect(waitReason(state, state.tasks.get(first)!)).toEqual({ _tag: 'Ready' })
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'ReviewQueue', ahead: { _tag: 'Task', task: first } })
  })))),
)

test('a later guidance group queues behind an earlier ready review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const root = TaskKey.make('task:root')
    const parent = TaskKey.make('task:parent')
    const child = TaskKey.make('task:child')
    let state = (yield* openRoot(journal, base, root)).state
    state = (yield* ownerInput(journal, {
      ...line(parent), read: state.read, move: 'open',
      input: partition(state, parent, [part(child, { _tag: 'Independent' })], maker),
    })).state
    state = yield* queued(journal, state, root, live)
    state = yield* queued(journal, state, child, live)
    const childPhase = state.tasks.get(child)?.phase
    if (childPhase?._tag !== 'Reviewing' || childPhase.assignment._tag !== 'Waiting')
      throw new Error('Missing child review')
    expect(waitReason(state, state.tasks.get(root)!)).toEqual({ _tag: 'Ready' })
    expect(waitReason(state, state.tasks.get(child)!)).toEqual({ _tag: 'ReviewQueue', ahead: { _tag: 'Task', task: root } })
  })))),
)

test('a full staff holds a sent start at capacity while its working attempts run', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const third = TaskKey.make('task:third')
    let state = base
    for (const key of [first, second, third]) state = (yield* openRoot(journal, state, key)).state
    state = (yield* startChild(journal, state, first, live, 'Work')).state
    state = (yield* startChild(journal, state, second, live, 'Work')).state
    expect(waitReason(state, state.tasks.get(first)!)).toEqual({ _tag: 'Ready' })
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Capacity', staff: hostStaff.key })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Capacity' })
  })))),
)

test('a paused staff is the reason before a full subagent slot', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const third = TaskKey.make('task:third')
    let state = base
    for (const key of [first, second, third]) state = (yield* openRoot(journal, state, key)).state
    state = (yield* startChild(journal, state, first, live, 'Work')).state
    state = (yield* startChild(journal, state, second, live, 'Work')).state
    // The host's two slots are held; the third start waits for a slot while the session is Live.
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Capacity', staff: hostStaff.key })
    // The engine's first condition is the live session: a paused staff holds the start even
    // though its slots are still full.
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Paused', staff: hostStaff.key })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Paused' })
  })))),
)

test('a paused session holds working work, and a staff without one says so', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const key = TaskKey.make('task:paused')
    let state = (yield* openRoot(journal, base, key)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} }, live)).state
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Ready' })
    expect(staffWaitReason(state, queueStaff)).toEqual({ _tag: 'NoSession' })
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'Paused', staff: hostStaff.key })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Paused' })
  })))),
)

test('a restarted task keeps its started attempt unsettled until it is reported', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const key = TaskKey.make('task:sample')
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    let state = (yield* send(journal, active.read)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} })).state
    // Ending the session restarts its work: the started attempt is now waiting for a report.
    const ended = (yield* observeSession(journal, state, session.key, 'Ended')).state
    expect(ended.tasks.get(key)?.phase._tag).toBe('Sent')
    expect(waitReason(ended, ended.tasks.get(key)!)).toEqual({ _tag: 'Unsettled', task: key, attempt: AttemptNumber.make(1) })
  })))),
)

// B30: the page and `work wait` share these words, so a held task always says who ends the
// wait and why; only a staff that is not moving waits without a task move, and it is shown.
test('every wait names who ends it and why, and a stuck staff is always shown', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const held = TaskKey.make('task:held')
    const later = TaskKey.make('task:later')
    const parent = TaskKey.make('task:parent')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: base.read, move: 'open',
      input: partition(base, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Independent' }),
        part(held, { _tag: 'Independent' }),
        part(later, { _tag: 'Serial', after: [first], needs: 'Result' }),
      ]),
    })).state
    // The serial part names the part that still holds it, and who ends that wait.
    const predecessor = waitReasonWords(state, state.tasks.get(later)!)!
    expect(String(predecessor.label)).toBe('Predecessor')
    expect(predecessor.title).toContain(first)
    expect(predecessor.title).toContain('Its assignee ends it.')
    // A full staff says which staff and what frees the slot.
    state = (yield* startChild(journal, state, first, live, 'Work')).state
    state = (yield* startChild(journal, state, held, live, 'Work')).state
    const capacity = waitReasonWords(state, state.tasks.get(second)!)!
    expect(String(capacity.label)).toBe('Capacity')
    expect(capacity.title).toContain(hostStaff.name)
    expect(capacity.title).toContain('no free subagent slot')
    const waiting = staffWaitingWords(state, hostStaff)
    expect(waiting.some((line) => line.includes(second) && line.includes('Capacity'))).toBe(true)
    // A paused staff is the only allowed stuck: its row says so, with who moves it.
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    const paused = waitReasonWords(state, state.tasks.get(second)!)!
    expect(String(paused.label)).toBe('Session paused')
    expect(paused.title).toContain(hostStaff.name)
    expect(paused.title).toContain('A resume or an end moves it.')
    expect(String(staffWaitWords(state, hostStaff)?.label)).toBe('Session paused')
    expect(staffWaitingWords(state, hostStaff).some((line) =>
      line.includes('This session') && line.includes('A resume or an end moves it.'))).toBe(true)
  })))),
)
