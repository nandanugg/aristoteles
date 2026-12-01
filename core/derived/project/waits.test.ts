import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  create, host, open, ownerInput, pipeline, session, startSession, staff, staffInput, subscription, withJournal,
} from '../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../src/store/proposal.probe.ts'
import { startWork } from '../../../src/store/project-activation.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, resultInput, reviewAs, send,
} from '../../../src/store/task.probe.ts'
import { maker } from '../../../src/store/staff-session.probe.ts'
import { observeSession, readOpenProject, reserveSession, startChild } from '../../actions/staff-session.ts'
import { recordTaskCommands } from '../../actions/task.ts'
import { Authority, submit } from '../../actions/project.ts'
import {
  AttemptNumber, Direction, Staff, StaffSessionKey, TaskKey, observationWaits, staffedIn, taskPromptCriteria,
  unsettledAttempt, type LiveSession, type Of, type Project,
} from '../../schema/project.ts'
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

// Drive a partitioned part to Done: start it, report an attempt, record the owner's command
// outcomes, and accept its own review under the bound host session.
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} })).state
      : project
    const reported = yield* staffInput(journal, { ...resultInput(working.read), key })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    return (yield* submit(journal, {
      ...line(key), read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line(key))) }))).state
  })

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
    expect(waitReason(project, project.tasks.get(parallel)!)).toEqual({ _tag: 'Contract' })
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

test('a dropped part waits on nothing: admission only gates the start out of Sent', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: active.read, move: 'open',
      input: partition(active, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Serial', after: [first], needs: 'Finished' }),
      ]),
    })).state
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
    state = (yield* staffInput(journal, {
      read: state.read, ...line(second), move: 'drop',
      input: { why: 'The sender retired this part.', found: { _tag: 'None' } },
    })).state
    expect(state.tasks.get(second)?.phase._tag).toBe('Dropped')
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Ready' })
  })))),
)

test('a serial part names the first blocker and skips a Finished drop', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const third = TaskKey.make('task:third')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: active.read, move: 'open',
      input: partition(active, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Independent' }),
        part(third, { _tag: 'Serial', after: [first, second], needs: 'Finished' }),
      ]),
    })).state
    // The order names its first unfinished part, not a fixed after[0].
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Predecessor', task: first })
    state = (yield* staffInput(journal, {
      read: state.read, ...line(first), move: 'drop',
      input: { why: 'The sender retired this part.', found: { _tag: 'None' } },
    })).state
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Predecessor', task: second })
    // A Dropped part satisfies a Finished order, so the last blocker releases the start.
    state = (yield* staffInput(journal, {
      read: state.read, ...line(second), move: 'drop',
      input: { why: 'The sender retired this part.', found: { _tag: 'None' } },
    })).state
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Ready' })
  })))),
)

test('a dropped predecessor that a Result order needs keeps blocking', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: active.read, move: 'open',
      input: partition(active, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Serial', after: [first], needs: 'Result' }),
      ]),
    })).state
    // Dropped before it ever reported, the predecessor still owes the Result its order needs.
    state = (yield* staffInput(journal, {
      read: state.read, ...line(first), move: 'drop',
      input: { why: 'The sender retired this part.', found: { _tag: 'None' } },
    })).state
    expect(state.tasks.get(first)?.phase._tag).toBe('Dropped')
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
  })))),
)

test('a Result order keeps a dropped predecessor after a done one', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const third = TaskKey.make('task:third')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: active.read, move: 'open',
      input: partition(active, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Independent' }),
        part(third, { _tag: 'Serial', after: [first, second], needs: 'Result' }),
      ]),
    })).state
    state = yield* finishPart(journal, state, first)
    expect(state.tasks.get(first)?.phase._tag).toBe('Done')
    state = (yield* staffInput(journal, {
      read: state.read, ...line(second), move: 'drop',
      input: { why: 'The sender retired this part.', found: { _tag: 'None' } },
    })).state
    expect(state.tasks.get(second)?.phase._tag).toBe('Dropped')
    // The done key is skipped, but the dropped one still owes the Result: a skip that
    // treated every Dropped part as finished would fall back to first and be wrong.
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Predecessor', task: second })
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
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'ReviewQueue' })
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
    expect(waitReason(state, state.tasks.get(child)!)).toEqual({ _tag: 'ReviewQueue' })
  })))),
)

test('a full staff holds its waiting review at capacity while a sent start is not held by it', () => withJournal((path) =>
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
    // A start from Sent runs in the staff's own session, so the full slots never hold it.
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Ready' })
    state = yield* queued(journal, state, third, live)
    // The waiting review does take a slot: the assign is refused until one frees.
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Capacity' })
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
    // The host's two slots are held; third's own Session start is open, so only its waiting
    // review occupies the capacity gate.
    state = yield* queued(journal, state, third, live)
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Capacity' })
    // The engine's first condition is the live session: a paused staff holds the review even
    // though its slots are still full.
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Paused' })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Paused' })
  })))),
)

test('a sent start waits for the role staff’s live session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base } = yield* ready(path)
    const key = TaskKey.make('task:unserved')
    // The maker staff holds no session, so the engine answers RetiredSession for the start.
    const state = (yield* send(journal, base.read, key, maker, pipeline)).state
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'NoSession' })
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
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'Paused' })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Paused' })
  })))),
)

test('a starting session leaves the staff row without a live one', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project } = yield* ready(path)
    expect(staffWaitReason(project, hostStaff)).toEqual({ _tag: 'Ready' })
    // End the bound session and reserve its replacement: until the pane acknowledges, the
    // latest session is Starting, so the engine would refuse a move with RetiredSession.
    const ended = (yield* observeSession(journal, project, session.key, 'Ended')).state
    const starting = StaffSessionKey.make('session:starting')
    const reserved = (yield* reserveSession(journal, ended, starting, hostStaff, staffedIn(ended))).state
    expect(reserved.sessions.get(starting)?._tag).toBe('Starting')
    expect(staffWaitReason(reserved, hostStaff)).toEqual({ _tag: 'NoSession' })
  })))),
)

test('a restarted task waits for a live session while its started attempt stays unsettled', () => withJournal((path) =>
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
    expect(unsettledAttempt(ended.tasks.get(key)!)).toBe(AttemptNumber.make(1))
    // A new session is the first thing the restarted part needs; the report waits after it.
    expect(waitReason(ended, ended.tasks.get(key)!)).toEqual({ _tag: 'NoSession' })
  })))),
)

test('a working attempt waits to account for the attempt it replaced', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const key = TaskKey.make('task:again')
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    let state = (yield* send(journal, active.read, key)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} })).state
    // The first attempt ends before it reports, so the restarted part starts a second one.
    state = (yield* observeSession(journal, state, session.key, 'Ended')).state
    const replacement = StaffSessionKey.make('session:second-try')
    const reserved = (yield* startSession(journal, state, {
      key: replacement, staff: session.staff.key, pane: session.pane, staffedIn: staffedIn(state),
    })).state
    const live = reserved.sessions.get(replacement)
    if (live?._tag !== 'Live') throw new Error('Missing the replacement session')
    state = (yield* staffInput(journal, { read: reserved.read, ...line(key), move: 'next', input: {} }, live)).state
    expect(state.tasks.get(key)?.phase._tag).toBe('Working')
    // The second attempt's report must first account for the first attempt.
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'Unsettled', attempt: AttemptNumber.make(1) })
  })))),
)

test('a successor waits on the dropped attempt of a returned part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const { key: ignored, ...draft } = draftFor(base, parent, host, pipeline)
    let state = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: {
        why: 'Keep the parts in order.', reviewFit: 'Each handoff is reviewable.',
        parts: [part(first, { _tag: 'Independent' }),
          part(second, { _tag: 'Serial', after: [first], needs: 'Finished' })],
      } } })).state
    state = (yield* startChild(journal, state, first, live, 'Work')).state
    state = (yield* staffInput(journal, { read: state.read, ...line(first), move: 'next', input: {
      attempt: 1, summary: 'Result',
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    // A reviewer whose session will end before the report: the review returns the part to Sent
    // with its previous result, so the sender's own session has ended when it drops the part.
    const reviewing = StaffSessionKey.make('session:reviewer-fixture')
    yield* startSession(journal, state, {
      key: reviewing, staff: pipelineStaff.key, pane: session.pane, staffedIn: staffedIn(state),
    })
    const opened = (yield* readOpenProject(journal))
    const reviewer = opened.sessions.get(reviewing)
    if (reviewer?._tag !== 'Live') throw new Error('Missing the reviewer session')
    state = (yield* startChild(journal, opened, first, reviewer, 'Review')).state
    state = (yield* observeSession(journal, state, session.key, 'Ended')).state
    const prompts = taskPromptCriteria(state, state.tasks.get(first)!)
    const facts = {
      outcomes: prompts.map((criterion) => criterion._tag === 'Rule'
        ? { _tag: 'Breaks' as const, rule: criterion, evidence: artifactQuote }
        : { _tag: 'Holds' as const, criterion, evidence: artifactQuote }),
      findings: [],
    }
    const reported = yield* submit(journal, { read: state.read, ...line(first), move: 'review', input: { facts } })
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(state, line(first), reviewer)) }))
    state = reported.state
    // The sender drops the returned part without a finding: the started attempt stays unsettled.
    const returning = StaffSessionKey.make('session:sender-fixture')
    yield* startSession(journal, state, {
      key: returning, staff: hostStaff.key, pane: session.pane, staffedIn: staffedIn(state),
    })
    const sending = (yield* readOpenProject(journal))
    const sender = sending.sessions.get(returning)
    if (sender?._tag !== 'Live') throw new Error('Missing the sender session')
    state = (yield* staffInput(journal, { read: sending.read, ...line(first), move: 'drop',
      input: { why: 'No longer needed.', found: { _tag: 'None' } } }, sender)).state
    expect(unsettledAttempt(state.tasks.get(first)!)).toBe(AttemptNumber.make(1))
    expect(observationWaits(state, state.tasks.get(second)!)).toEqual([first])
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
  })))),
)
