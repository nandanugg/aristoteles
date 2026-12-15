import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { waitOnProject } from '../../../adapters/cli/commands/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, startSession, staff, staffInput, subscription, withJournal,
} from '../../../src/store/project.probe.ts'
import {
  acceptStaffing, cliProposal, evidence, minorRisk, proposeStaffing, settingsValue, stagesAndRelations,
} from '../../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey,
  taskLine, toWorking,
} from '../../../src/store/task.probe.ts'
import { maker } from '../../../src/store/staff-session.probe.ts'
import { assignProposalReview } from '../../actions/proposal.ts'
import { observeSession, readOpenProject, reserveSession, startChild } from '../../actions/staff-session.ts'
import { recordTaskCommands } from '../../actions/task.ts'
import { Authority, submit } from '../../actions/project.ts'
import {
  AttemptNumber, Direction, ProposalKey, ProposalValue, StaffingPlan, StaffSessionKey, TaskKey,
  attemptToDrop, attemptToObserve, hostRole, inheritedAttempt, observationWaits, responsibilityOf,
  staffOf, staffedIn, taskAdmission, taskPromptCriteria, taskStart, unsettledAttempt,
  type LiveSession, type Of, type Project, Staff,
} from '../../schema/project.ts'
import { hostReviewQueue, hostTaskGroups } from '../../state/host-review.ts'
import { projectTaskWords, staffWaitWords, staffWaitingWords, waitReasonWords } from '../../../adapters/words/project.ts'
import type { Journal } from '../../services/project.ts'
import { dropRequiresFinding } from './replay/derivation.probe.ts'
import { staffWaitReason, taskDuty, waitReason } from './waits.ts'

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' } })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    ...[1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key })),
    { name: 'Stage maker review', role: host.key, reviewer: maker.key },
    { name: 'Maker', role: maker.key },
  ]),
})

// A host with two slots, a hosted maker with none, and a pipeline that reviews for itself.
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

// Send a root task, start it, report, record the owner's command outcomes, and leave it
// waiting for review.
const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const part = (task: Of<typeof TaskKey>, order: unknown) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', stage: 'Stage 1',
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const },
  order, why: 'This part fits one attempt.',
})

const partition = (
  project: Project, parent: Of<typeof TaskKey>, parts: readonly ReturnType<typeof part>[],
  reviewer = pipeline,
) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, reviewer)
  return { _tag: 'Partition' as const, ...draft, partition: {
    why: 'Keep the parts in order.', reviewFit: 'Each handoff is reviewable.',
    parts: parts.map((part) => ({ ...part, stage: draft.stage, reviewer: draft.reviewer })) as typeof parts,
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
      ...line(key), read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line(key))) }))).state
  })

test('admission names the predecessor, the contract, and the replaced part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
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
        { ...part(first, { _tag: 'Independent' }), stage: 'host' },
        { ...part(parallel, { _tag: 'Parallel' }), stage: 'host' },
        { ...part(replacement, { _tag: 'Serial', after: [first], needs: 'Result' }), stage: 'host' },
      ] },
    })).state
    expect(waitReason(replaced, replaced.tasks.get(second)!)).toEqual({ _tag: 'Replaced' })
  })))),
)

test('a dropped part waits on nothing: admission only gates the start out of Sent', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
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
    const active = yield* activateTasks(journal, opened.state)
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
    const active = yield* activateTasks(journal, opened.state)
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
    const active = yield* activateTasks(journal, opened.state)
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

test('a later guidance group waits in the host review queue', () => withJournal((path) =>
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
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Capacity', staff: hostStaff.key })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Capacity', staff: hostStaff.key })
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
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Capacity', staff: hostStaff.key })
    // The engine's first condition is the live session: a paused staff holds the review even
    // though its slots are still full.
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    expect(waitReason(state, state.tasks.get(third)!)).toEqual({ _tag: 'Paused', staff: hostStaff.key })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Paused', staff: hostStaff.key })
  })))),
)

test('a sent start waits for the role staff’s live session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base } = yield* ready(path)
    const key = TaskKey.make('task:unserved')
    // The maker staff holds no session, so the engine answers RetiredSession for the start.
    const state = (yield* send(journal, base.read, key, maker, pipeline)).state
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'NoSession', staff: queueStaff.key })
    expect(String(waitReasonWords(state, state.tasks.get(key)!)?.title))
      .toBe(`The owner launches ${queueStaff.name}’s session.`)
  })))),
)

test('a paused session holds working work, and a staff without one says so', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const key = TaskKey.make('task:paused')
    let state = (yield* openRoot(journal, base, key)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} }, live)).state
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Ready' })
    expect(staffWaitReason(state, queueStaff)).toEqual({ _tag: 'NoSession', staff: queueStaff.key })
    expect(String(staffWaitWords(state, queueStaff)?.title))
      .toBe(`The owner launches ${queueStaff.name}’s session.`)
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'Paused', staff: hostStaff.key })
    expect(staffWaitReason(state, hostStaff)).toEqual({ _tag: 'Paused', staff: hostStaff.key })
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
    expect(staffWaitReason(reserved, hostStaff)).toEqual({ _tag: 'NoSession', staff: hostStaff.key })
  })))),
)

test('a restarted task waits for a live session while its started attempt stays unsettled', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const key = TaskKey.make('task:sample')
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    let state = (yield* send(journal, active.read)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} })).state
    // Ending the session restarts its work: the started attempt is now waiting for a report.
    const ended = (yield* observeSession(journal, state, session.key, 'Ended')).state
    expect(ended.tasks.get(key)?.phase._tag).toBe('Sent')
    expect(unsettledAttempt(ended.tasks.get(key)!)).toBe(AttemptNumber.make(1))
    // A new session is the first thing the restarted part needs; the report waits after it.
    expect(waitReason(ended, ended.tasks.get(key)!)).toEqual({ _tag: 'NoSession', staff: staff.key })
  })))),
)

test('a working attempt waits to account for the attempt it replaced', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const key = TaskKey.make('task:again')
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    let state = (yield* send(journal, active.read, key)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} })).state
    // The first attempt ends before it reports, so the restarted part starts a second one.
    state = (yield* observeSession(journal, state, session.key, 'Ended')).state
    const replacement = StaffSessionKey.make('session:second-try')
    const reserved = (yield* startSession(journal, state, {
      key: replacement, staff: session.staff, address: session.address, staffedIn: staffedIn(state),
    })).state
    const live = reserved.sessions.get(replacement)
    if (live?._tag !== 'Live') throw new Error('Missing the replacement session')
    state = (yield* staffInput(journal, { read: reserved.read, ...line(key), move: 'next', input: {} }, live)).state
    expect(state.tasks.get(key)?.phase._tag).toBe('Working')
    // The second attempt's report must first account for the first attempt.
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'Unsettled', task: key, attempt: AttemptNumber.make(1) })
  })))),
)

test('a dropped returned part is already settled for its successor', () => withJournal((path) =>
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
      attempt: 1, answer: 'Result',
      files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    // A reviewer whose session will end before the report: the review returns the part to Sent
    // with its previous result, so the sender's own session has ended when it drops the part.
    const reviewing = StaffSessionKey.make('session:reviewer-fixture')
    yield* startSession(journal, state, {
      key: reviewing, staff: pipelineStaff.key, address: session.address, staffedIn: staffedIn(state),
    })
    const opened = (yield* readOpenProject(journal))
    const reviewer = opened.sessions.get(reviewing)
    if (reviewer?._tag !== 'Live') throw new Error('Missing the reviewer session')
    state = (yield* startChild(journal, opened, first, reviewer, 'Review')).state
    state = (yield* observeSession(journal, state, session.key, 'Ended')).state
    const prompts = taskPromptCriteria(state, state.tasks.get(first)!)
    const findings = {
      outcomes: prompts.map((criterion) => criterion._tag === 'Rule'
        ? { _tag: 'Breaks' as const, criterion, evidence: artifactQuote }
        : { _tag: 'Holds' as const, criterion, evidence: artifactQuote }),
      notes: [],
    }
    const reported = yield* submit(journal, { read: state.read, ...line(first), move: 'review', input: { findings } })
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(state, line(first), reviewer)) }))
    state = reported.state
    // The sender drops the returned part without a finding: its retained result is the
    // observation, so the attempt is already settled and the successor may start.
    const returning = StaffSessionKey.make('session:sender-fixture')
    yield* startSession(journal, state, {
      key: returning, staff: hostStaff.key, address: session.address, staffedIn: staffedIn(state),
    })
    const sending = (yield* readOpenProject(journal))
    const sender = sending.sessions.get(returning)
    if (sender?._tag !== 'Live') throw new Error('Missing the sender session')
    state = (yield* staffInput(journal, { read: sending.read, ...line(first), move: 'drop',
      input: { why: 'No longer needed.', found: { _tag: 'None' } } }, sender)).state
    expect(state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' } })
    expect(unsettledAttempt(state.tasks.get(first)!)).toBeUndefined()
    expect(observationWaits(state, state.tasks.get(second)!)).toEqual([])
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Ready' })
    state = (yield* staffInput(journal, { read: state.read, ...line(second), move: 'next', input: {} }, sender)).state
    expect(state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })
  })))),
)

test('a waiting member of a running hosted group keeps the group’s place without a throw', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const parent = TaskKey.make('task:parent')
    const child = TaskKey.make('task:child')
    let state = (yield* openRoot(journal, base, first)).state
    state = yield* queued(journal, state, first, live)
    state = (yield* startChild(journal, state, first, live, 'Review')).state
    state = (yield* openRoot(journal, state, second)).state
    state = yield* queued(journal, state, second, live)
    // The running group keeps its place in the queue; the waiting member no longer has a
    // queue lookup to throw on.
    expect(hostReviewQueue(state).map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key))
      .toEqual([first])
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'ReviewQueue' })
    // A later waiting group queues after the running group, so the list still shows the
    // running group's place before it.
    state = (yield* ownerInput(journal, {
      ...line(parent), read: state.read, move: 'open',
      input: partition(state, parent, [part(child, { _tag: 'Independent' })], maker),
    })).state
    state = yield* queued(journal, state, child, live)
    expect(hostTaskGroups(state).some(({ members }) => members.some(({ key }) => key === first))).toBe(false)
    expect(hostReviewQueue(state).map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key))
      .toEqual([first, child])
    // The waiting member must not throw and its reason stays generic, never naming one entry.
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'ReviewQueue' })
    const words = waitReasonWords(state, state.tasks.get(second)!)!
    expect(String(words.title)).toBe('Wait for review in the host queue. The host opens the review.')
    expect(words.title).not.toContain(child)
    const waiting = staffWaitingWords(state, hostStaff)
    expect(waiting.some((row) => row.includes(second) && row.includes('Review queue'))).toBe(true)
    expect(waiting.some((row) => row.includes('1. Running') && row.includes('First work'))).toBe(true)
    expect(waiting.some((row) => row.includes('2. Waiting') && row.includes(child))).toBe(true)
  })))),
)

test('a proposal and a later task keep one host queue order', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const plan = {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const proposal = ProposalKey.make('proposal:waiting')
    let state = (yield* proposeStaffing(journal, base, plan, proposal)).state
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: proposal, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const key = TaskKey.make('task:queued')
    state = (yield* openRoot(journal, state, key)).state
    state = yield* queued(journal, state, key, live)
    expect(waitReason(state, state.tasks.get(key)!)).toEqual({ _tag: 'ReviewQueue' })
    const words = waitReasonWords(state, state.tasks.get(key)!)!
    expect(words.title).not.toContain(proposal)
    expect(String(words.title)).toBe('Wait for review in the host queue. The host opens the review.')
    const queue = hostReviewQueue(state)
    expect(queue.map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key))
      .toEqual([proposal, key])
  })))),
)

test('the review queue orders two task groups and a proposal oldest first with adjacent positions', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const root = TaskKey.make('task:root')
    const parent = TaskKey.make('task:parent')
    const child = TaskKey.make('task:child')
    let state = (yield* openRoot(journal, base, root)).state
    state = yield* queued(journal, state, root, live)
    const plan = {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const proposal = ProposalKey.make('proposal:queue')
    state = (yield* proposeStaffing(journal, state, plan, proposal)).state
    state = (yield* cliProposal(journal, state, {
      line: 'Proposal', key: proposal, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    // The child reviews under its own direction, so it is a second task group.
    state = (yield* ownerInput(journal, {
      ...line(parent), read: state.read, move: 'open',
      input: partition(state, parent, [part(child, { _tag: 'Independent' })], maker),
    })).state
    state = yield* queued(journal, state, child, live)
    const queue = hostReviewQueue(state)
    const keys = queue.map((entry) => entry._tag === 'Task' ? entry.task.key : entry.proposal.key)
    expect(keys).toEqual([root, proposal, child])
    const positions = queue.map((entry) => {
      if (entry._tag === 'Task') {
        if (entry.task.phase._tag !== 'Reviewing') throw new Error('A task queue entry must be reviewing')
        return entry.task.phase.assignment.queuedIn
      }
      if (entry.proposal.phase._tag !== 'Reviewing') throw new Error('A proposal queue entry must be reviewing')
      return entry.proposal.phase.assignment.queuedIn
    })
    expect(queue.map(({ previous }) => previous)).toEqual([null, positions[0]!, positions[1]!])
    expect(queue.map(({ next }) => next)).toEqual([positions[1]!, positions[2]!, null])
    expect(positions[0]!).toBeLessThan(positions[1]!)
    expect(positions[1]!).toBeLessThan(positions[2]!)
  })))),
)

test('a raised predecessor names the moves that end it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: base.read, move: 'open',
      input: partition(base, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Serial', after: [first], needs: 'Result' }),
      ], maker),
    })).state
    state = (yield* staffInput(journal, { read: state.read, ...line(first), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, {
      read: state.read, ...line(first), move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
    }, live)).state
    expect(state.tasks.get(first)?.phase._tag).toBe('Raised')
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
    const words = waitReasonWords(state, state.tasks.get(second)!)!
    expect(words.title).not.toContain('Nobody')
    expect(words.title).toContain('Its sender')
    expect(words.title).toContain('drop')
    expect(words.title).toContain('split')
    expect(words.title).toContain('owner takes it as is')
  })))),
)

test('a dropped Result successor names the sender and the parent re-split', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: base.read, move: 'open',
      input: partition(base, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Serial', after: [first], needs: 'Result' }),
      ], maker),
    })).state
    state = (yield* staffInput(journal, {
      read: state.read, ...line(first), move: 'drop', input: { why: 'This part is no longer needed.' },
    }, live)).state
    expect(state.tasks.get(first)?.phase._tag).toBe('Dropped')
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
    const words = waitReasonWords(state, state.tasks.get(second)!)!
    expect(words.title).not.toContain('Nobody')
    expect(words.title).toContain('Its sender')
    expect(words.title).toContain('drops or splits this task')
    expect(words.title).toContain(`re-splits ${parent}`)
  })))),
)

// A Serial Finished successor waits for a dropped, unobserved attempt through observationWaits,
// not the admission rule: the next assignee owes the observation, not "Nobody".
test('a dropped unobserved predecessor names the observation duty', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let state = (yield* ownerInput(journal, {
      ...line(parent), read: base.read, move: 'open',
      input: partition(base, parent, [
        part(first, { _tag: 'Independent' }),
        part(second, { _tag: 'Serial', after: [first], needs: 'Finished' }),
      ], maker),
    })).state
    // Work first, request its drop, and end the session before the staff confirms: the close
    // leaves the attempt genuinely unobserved for the Finished successor.
    state = (yield* staffInput(journal, { read: state.read, ...line(first), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, {
      read: state.read, ...line(first), move: 'drop', input: { why: 'Drop after the request.' },
    }, live)).state
    state = (yield* observeSession(journal, state, live.key, 'Ended')).state
    expect(state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
    expect(unsettledAttempt(state.tasks.get(first)!)).toBe(AttemptNumber.make(1))
    expect(observationWaits(state, state.tasks.get(second)!)).toEqual([first])
    expect(waitReason(state, state.tasks.get(second)!)).toEqual({ _tag: 'Predecessor', task: first })
    const words = waitReasonWords(state, state.tasks.get(second)!)!
    expect(words.title).not.toContain('Nobody')
    expect(words.title).toContain('never observed')
    expect(words.title).toContain('Its sender reports what it found and settles the drop.')
    // The dropped task itself owes its sender the settle move while the finding is missing.
    expect(waitReason(state, state.tasks.get(first)!))
      .toEqual({ _tag: 'Unsettled', task: first, attempt: AttemptNumber.make(1) })
    expect(taskDuty(state.tasks.get(first)!)).toBe('Sender')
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
    const reviewed = TaskKey.make('task:reviewed')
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
    // A full staff says which staff and what frees the slot. The reviewed root must be a
    // waiting review to take a slot; a Sent start runs in the staff's own session.
    state = (yield* startChild(journal, state, first, live, 'Work')).state
    state = (yield* startChild(journal, state, held, live, 'Work')).state
    state = (yield* openRoot(journal, state, reviewed)).state
    state = yield* queued(journal, state, reviewed, live)
    const capacity = waitReasonWords(state, state.tasks.get(reviewed)!)!
    expect(String(capacity.label)).toBe('Capacity')
    expect(capacity.title).toContain(hostStaff.name)
    expect(capacity.title).toContain('no free subagent slot')
    const waiting = staffWaitingWords(state, hostStaff)
    expect(waiting.some((line) => line.includes(reviewed) && line.includes('Capacity'))).toBe(true)
    // A paused staff is the only allowed stuck: its row says so, with who moves it.
    state = (yield* observeSession(journal, state, live.key, 'Paused')).state
    const paused = waitReasonWords(state, state.tasks.get(reviewed)!)!
    expect(String(paused.label)).toBe('Session paused')
    expect(paused.title).toContain(hostStaff.name)
    expect(paused.title).toContain('A resume or an end moves it.')
    expect(String(staffWaitWords(state, hostStaff)?.label)).toBe('Session paused')
    expect(staffWaitingWords(state, hostStaff).some((line) =>
      line.includes('This session') && line.includes('A resume or an end moves it.'))).toBe(true)
  })))),
)

test('taskStart derives admission and observation inputs without storing a mayStart answer', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state)
    const key = TaskKey.make('task:start-derivation')
    const sent = (yield* send(journal, active.read, key)).state
    const task = sent.tasks.get(key)!
    const start = taskStart(sent, task)
    expect(start).toEqual({ admission: taskAdmission(sent, task), observation: observationWaits(sent, task) })
    expect('mayStart' in start).toBe(false)
    expect(start.admission === 'Ready' && start.observation.length === 0).toBe(true)
  })))), 10_000)

const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const

const unsettledDroppedPair = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = yield* activateTasks(journal, opened.state)
  const parent = TaskKey.make('task:parent')
  const first = TaskKey.make('task:first')
  const second = TaskKey.make('task:second')
  project = (yield* ownerInput(journal, {
    ...line(parent), read: project.read, move: 'open',
    input: partition(project, parent, [
      part(first, { _tag: 'Independent' }),
      part(second, { _tag: 'Serial', after: [first], needs: 'Finished' }),
    ]),
  })).state
  const working = (yield* staffInput(journal, { ...line(first), read: project.read, move: 'next', input: {} }, session)).state
  const requested = (yield* staffInput(journal, {
    ...line(first), read: working.read, move: 'drop', input: { why: 'The part is no longer needed.' },
  }, session)).state
  const dropped = (yield* observeSession(journal, requested, session.key, 'Ended')).state
  return { working, dropped, first, second }
})

const withReplacementSender = (journal: Journal, project: Project) => Effect.gen(function* () {
  const replacementKey = StaffSessionKey.make('session:settle-' + project.read)
  const started = (yield* startSession(journal, project, {
    key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
  })).state
  const sender = started.sessions.get(replacementKey)
  if (sender?._tag !== 'Live') throw new Error('Missing replacement sender session')
  return { project: started, sender }
})

test('projectTaskWords renders a sent task’s pinned responsibility', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state)
    const role = hostRole(started)
    const reviewer = staffOf(started, role.key)!
    const live = [...started.sessions.values()].find((item) => item._tag === 'Live' && item.staff === reviewer.key)
    if (live?._tag !== 'Live') throw new Error('Missing host session for the responsibility review')
    const proposalKey = ProposalKey.make('proposal:responsibility-brief')
    const proposalLine = { line: 'Proposal', key: proposalKey } as const
    const value = Schema.decodeUnknownSync(ProposalValue)({
      _tag: 'Role', change: {
        _tag: 'Edited', role: role.key, icon: role.icon,
        summary: { lead: 'Write clearer results', points: ['Write clearer results'] },
        introduction: 'Read the result first',
        duties: ['Write the result', 'Name the evidence'],
      },
    })
    const drafted = yield* cliProposal(journal, started, {
      ...proposalLine, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
    })
    const submitted = yield* cliProposal(journal, drafted.state, { ...proposalLine, move: 'submit', input: { value } })
    const assigned = yield* assignProposalReview(journal, submitted.state.proposals.get(proposalKey)!, live, submitted.state.read)
    const reviewing = assigned.state.proposals.get(proposalKey)
    if (reviewing?.phase._tag !== 'Reviewing' || reviewing.phase.assignment._tag !== 'Assigned')
      throw new Error('Missing assigned responsibility review')
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...proposalLine, move: 'review', input: { findings: evidence('Holds', 'Edited'), risk: minorRisk },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn: reviewing.phase.assignment.queuedIn })
    const accepted = reviewed.state.proposals.get(proposalKey)?.phase._tag === 'Accepted'
      ? reviewed.state
      : (yield* cliProposal(journal, reviewed.state, { ...proposalLine, move: 'accept', input: {} })).state
    const current = responsibilityOf(accepted, role.key)!
    const sent = (yield* send(journal, accepted.read)).state
    const brief = projectTaskWords(sent, sent.tasks.get(taskKey)!)
    expect(brief).toContain(`responsibility version ${current.number}`)
    expect(brief).toContain('Name the evidence')
  })))),
)

test('dropRequiresFinding is false for a Working task whose drop requests a stop first', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { working, first } = yield* unsettledDroppedPair(journal)
    expect(dropRequiresFinding(working, working.tasks.get(first)!)).toBe(false)
  })))),
)

test('dropRequiresFinding is true for a dropped task with an unsettled attempt', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first } = yield* unsettledDroppedPair(journal)
    expect(dropRequiresFinding(dropped, dropped.tasks.get(first)!)).toBe(true)
  })))),
)

test('waitReasonWords on an unsettled dropped task names the sender’s settle duty', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first } = yield* unsettledDroppedPair(journal)
    expect(waitReasonWords(dropped, dropped.tasks.get(first)!)!.title)
      .toContain('Its sender reports what it found and settles the drop.')
  })))),
)

test('projectTaskWords on an unsettled dropped task tells the sender to settle the drop', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first } = yield* unsettledDroppedPair(journal)
    expect(projectTaskWords(dropped, dropped.tasks.get(first)!)).toContain('settle the drop')
  })))),
)

test('a Serial Finished successor of an unsettled dropped task has Ready admission alongside its observation wait', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first, second } = yield* unsettledDroppedPair(journal)
    const successor = dropped.tasks.get(second)!
    expect(taskAdmission(dropped, successor)).toBe('Ready')
    expect(observationWaits(dropped, successor)).toEqual([first])
  })))),
)

test('waitOnProject offers the sender the settle move rather than the blocked successor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first } = yield* unsettledDroppedPair(journal)
    const { project, sender } = yield* withReplacementSender(journal, dropped)
    const offered = yield* waitOnProject(journal, Effect.succeed(sender.key), project.read)
    expect(offered.step).toMatchObject({
      _tag: 'Available', for: 'Stop', subject: { _tag: 'Task', task: { key: first } },
    })
  })))),
)

test('dropRequiresFinding is false for a settled dropped task', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first } = yield* unsettledDroppedPair(journal)
    const { project, sender } = yield* withReplacementSender(journal, dropped)
    const settled = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    expect(dropRequiresFinding(settled, settled.tasks.get(first)!)).toBe(false)
  })))),
)

test('a settled dropped task leaves no sender duty or wait reason', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first } = yield* unsettledDroppedPair(journal)
    const { project, sender } = yield* withReplacementSender(journal, dropped)
    const settled = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    const task = settled.tasks.get(first)!
    expect(unsettledAttempt(task)).toBeUndefined()
    expect(taskDuty(task)).toBe('None')
    expect(waitReason(settled, task)).toEqual({ _tag: 'Ready' })
  })))),
)

test('settling a dropped predecessor clears observationWaits on its Serial Finished successor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { dropped, first, second } = yield* unsettledDroppedPair(journal)
    const { project, sender } = yield* withReplacementSender(journal, dropped)
    const settled = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    expect(observationWaits(settled, settled.tasks.get(second)!)).toEqual([])
  })))),
)

const liveSessionFor = (project: Project, key = session.key) => {
  const found = project.sessions.get(key)
  if (found?._tag !== 'Live') throw new Error('Expected a live session')
  return found
}

const crashedSentTask = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const ended = (yield* observeSession(journal, working, session.key, 'Ended')).state
  const replaced = yield* withReplacementSender(journal, ended)
  return { ended, replaced: replaced.project, actor: replaced.sender }
})

const crashedWorkingAttempt2 = (journal: Journal) => Effect.gen(function* () {
  const { replaced, actor } = yield* crashedSentTask(journal)
  const picked = (yield* staffInput(journal, { ...line(taskKey), read: replaced.read, move: 'next', input: {} }, actor)).state
  return { project: picked, actor }
})

const serialPairOpen = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = yield* activateTasks(journal, opened.state)
  const parent = TaskKey.make('task:pair-parent')
  const first = TaskKey.make('task:pair-first')
  const second = TaskKey.make('task:pair-second')
  project = (yield* ownerInput(journal, {
    ...line(parent), read: project.read, move: 'open',
    input: partition(project, parent, [
      part(first, { _tag: 'Independent' }),
      part(second, { _tag: 'Serial', after: [first], needs: 'Finished' }),
    ]),
  })).state
  return { project, first, second, actor: liveSessionFor(project) }
})

const workRaisedWithPriorFindingPair = (journal: Journal) => Effect.gen(function* () {
  let { project, first, second, actor } = yield* serialPairOpen(journal)
  project = (yield* staffInput(journal, { ...line(first), read: project.read, move: 'next', input: {} }, actor)).state
  project = (yield* observeSession(journal, project, actor.key, 'Ended')).state
  const replaced = yield* withReplacementSender(journal, project)
  project = (yield* staffInput(journal, { ...line(first), read: replaced.project.read, move: 'next', input: {} }, replaced.sender)).state
  project = (yield* staffInput(journal, {
    ...line(first), read: project.read, move: 'raise',
    input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: finding('Partly') },
  }, replaced.sender)).state
  return { project, actor: replaced.sender, first, second }
})

const reviewReturnedWorking = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection)).state
  const ended = (yield* observeSession(journal, working, session.key, 'Ended')).state
  const replaced = yield* withReplacementSender(journal, ended)
  const picked = (yield* staffInput(journal, { ...line(taskKey), read: replaced.project.read, move: 'next', input: {} }, replaced.sender)).state
  const reported = (yield* staffInput(journal, resultInput(picked.read, 7, 2, 'Finished'), replaced.sender)).state
  const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, taskKey, liveSessionFor(ready, replaced.sender.key), 'Review')).state
  const returned = (yield* reportReview(journal, assigned, 'Breaks', taskLine,
    reviewAs(assigned, taskLine, liveSessionFor(assigned, replaced.sender.key)))).state
  return { project: returned, actor: liveSessionFor(returned, replaced.sender.key) }
})

const raisedRetainedReview = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal, promptDirection, settingsValue(0))).state
  const reported = (yield* staffInput(journal, resultInput(working.read))).state
  const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, taskKey, liveSessionFor(ready), 'Review')).state
  return (yield* reportReview(journal, assigned, 'Breaks')).state
})

const tryAgainSent = (journal: Journal) => Effect.gen(function* () {
  const raised = yield* raisedRetainedReview(journal)
  const assessed = (yield* staffInput(journal, {
    ...line(taskKey), read: raised.read, move: 'assess',
    input: { missed: 'MovingArtifact', why: 'The artifact changed after the attempt.' },
  })).state
  return (yield* staffInput(journal, { ...line(taskKey), read: assessed.read, move: 'tryAgain', input: {} })).state
})

const droppedTryAgainSent = (journal: Journal) => Effect.gen(function* () {
  const retried = yield* tryAgainSent(journal)
  return (yield* ownerInput(journal, {
    ...line(taskKey), read: retried.read, move: 'drop',
    input: { why: 'The retried brief is no longer needed.' },
  })).state
})

const resplitHostPart = (key: string) => ({
  ...part(TaskKey.make('task:' + key), { _tag: 'Independent' }),
  stage: 'host',
})

const resplitPlan = (left: string, right: string) => ({
  why: 'Separate the work by purpose.',
  reviewFit: 'The handoff can be reviewed in one pass.',
  parts: [resplitHostPart(left), resplitHostPart(right)],
})

const resplitRaisedTask = (journal: Journal) => Effect.gen(function* () {
  const working = (yield* toWorking(journal)).state
  const raised = (yield* staffInput(journal, {
    ...line(taskKey), read: working.read, move: 'raise',
    input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
  })).state
  const split = (yield* ownerInput(journal, {
    ...line(taskKey), read: raised.read, move: 'split',
    input: resplitPlan('split-left', 'split-right'),
  })).state
  return { split, left: TaskKey.make('task:split-left'), actor: liveSessionFor(split) }
})

const resplitGrandchildTask = (journal: Journal) => Effect.gen(function* () {
  const { split, left, actor } = yield* resplitRaisedTask(journal)
  const nested = (yield* staffInput(journal, {
    ...line(left), read: split.read, move: 'split',
    input: resplitPlan('deep-left', 'deep-right'),
  }, actor)).state
  return { nested, deep: TaskKey.make('task:deep-left'), actor: liveSessionFor(nested) }
})

const requestedDropPair = (journal: Journal) => Effect.gen(function* () {
  let { project, first, second, actor } = yield* serialPairOpen(journal)
  project = (yield* staffInput(journal, { ...line(first), read: project.read, move: 'next', input: {} }, actor)).state
  project = (yield* staffInput(journal, {
    ...line(first), read: project.read, move: 'drop', input: { why: 'The part is no longer needed.' },
  }, actor)).state
  return { project, first, second, actor }
})

const readyToReviewPair = (journal: Journal) => Effect.gen(function* () {
  let { project, first, second, actor } = yield* serialPairOpen(journal)
  project = (yield* staffInput(journal, { ...line(first), read: project.read, move: 'next', input: {} }, actor)).state
  project = (yield* staffInput(journal, {
    ...line(first), read: project.read, move: 'next',
    input: { attempt: 1, answer: 'The part observed the artifact.' },
  }, actor)).state
  return { project, first, second, actor }
})

test('projectTaskWords on a crashed Sent task opens with the observation notice', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { ended } = yield* crashedSentTask(journal)
    const words = projectTaskWords(ended, ended.tasks.get(taskKey)!)
    expect(words.startsWith('Observe what attempt 1 left and report it.')).toBe(true)
    expect(words).toContain('Already done: that is the result; do not redo it.')
    expect(words).toContain('Not done: do it.')
    expect(words).toContain('Partly done: report what stands first, then finish it.')
    expect(words).toContain('Attempt 1 has no reported result; it stays unsettled.')
  })))),
)

test('waitOnProject offers Report on a Sent task with an unsettled attempt', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { replaced, actor } = yield* crashedSentTask(journal)
    const wait = yield* waitOnProject(journal, Effect.succeed(actor.key), replaced.read)
    expect(wait.step).toMatchObject({ _tag: 'Available', for: 'Report' })
  })))),
)

test('attemptToObserve keeps the crashed attempt after pickup starts attempt 2', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project } = yield* crashedWorkingAttempt2(journal)
    expect(attemptToObserve(project, project.tasks.get(taskKey)!)).toBe(AttemptNumber.make(1))
  })))),
)

test('waitOnProject offers Report while Working on an attempt replacing a crashed one', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* crashedWorkingAttempt2(journal)
    const continued = yield* waitOnProject(journal, Effect.succeed(actor.key), project.read)
    expect(continued.step).toMatchObject({ _tag: 'Available', for: 'Report' })
  })))),
)

test('projectTaskWords keeps the observation notice while Working on an attempt replacing a crashed one', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project } = yield* crashedWorkingAttempt2(journal)
    expect(projectTaskWords(project, project.tasks.get(taskKey)!))
      .toContain('Observe what attempt 1 left and report it.')
  })))),
)

test('projectTaskWords on a Raised task with a finding renders the finding quote', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* crashedWorkingAttempt2(journal)
    const raised = (yield* staffInput(journal, {
      ...line(taskKey), read: project.read, move: 'raise',
      input: { attempt: 2, reason: 'TooBig', evidence: [artifactQuote], found: finding('Partly') },
    }, actor)).state
    expect(projectTaskWords(raised, raised.tasks.get(taskKey)!)).toContain('Found: Partly · output:1–1 7')
  })))),
)

test('attemptToDrop still names the raised attempt when a Work raise carries an earlier attempt’s finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first } = yield* workRaisedWithPriorFindingPair(journal)
    expect(attemptToDrop(project, project.tasks.get(first)!)).toBe(AttemptNumber.make(2))
  })))),
)

test('dropRequiresFinding is true on a Work raise whose finding observed an earlier attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first } = yield* workRaisedWithPriorFindingPair(journal)
    expect(dropRequiresFinding(project, project.tasks.get(first)!)).toBe(true)
  })))),
)

test('taskAdmission holds a Serial Finished successor at Predecessor while its predecessor is Work-raised', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, second } = yield* workRaisedWithPriorFindingPair(journal)
    expect(taskAdmission(project, project.tasks.get(second)!, project.read)).toBe('Predecessor')
  })))),
)

test('taskAdmission becomes Ready for a Serial Finished successor once its Work-raised predecessor drops with a finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor, first, second } = yield* workRaisedWithPriorFindingPair(journal)
    const dropped = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('NotStarted') },
    }, actor)).state
    expect(taskAdmission(dropped, dropped.tasks.get(second)!, dropped.read)).toBe('Ready')
  })))),
)

test('attemptToObserve is undefined on a review-returned Working attempt whose predecessor was already observed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project } = yield* reviewReturnedWorking(journal)
    expect(attemptToObserve(project, project.tasks.get(taskKey)!)).toBeUndefined()
  })))),
)

test('waitReason is Ready on a review-returned Working attempt whose predecessor was already observed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project } = yield* reviewReturnedWorking(journal)
    expect(waitReason(project, project.tasks.get(taskKey)!)).toEqual({ _tag: 'Ready' })
  })))),
)

test('projectTaskWords on a review-returned Working attempt omits the settled earlier attempt’s observation notice', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project } = yield* reviewReturnedWorking(journal)
    expect(projectTaskWords(project, project.tasks.get(taskKey)!)).not.toContain('Observe what attempt 1 left')
  })))),
)

test('attemptToObserve names the crashed review-returned attempt when it returns to Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedWorking(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    expect(attemptToObserve(crashed, crashed.tasks.get(taskKey)!)).toBe(AttemptNumber.make(2))
  })))),
)

test('attemptToObserve keeps the crashed review-returned attempt after pickup starts attempt 3', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedWorking(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* withReplacementSender(journal, crashed)
    const picked = (yield* staffInput(journal, {
      ...line(taskKey), read: replaced.project.read, move: 'next', input: {},
    }, replaced.sender)).state
    expect(attemptToObserve(picked, picked.tasks.get(taskKey)!)).toBe(AttemptNumber.make(2))
  })))),
)

test('waitReason is Unsettled on the crashed review-returned attempt after pickup', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedWorking(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* withReplacementSender(journal, crashed)
    const picked = (yield* staffInput(journal, {
      ...line(taskKey), read: replaced.project.read, move: 'next', input: {},
    }, replaced.sender)).state
    expect(waitReason(picked, picked.tasks.get(taskKey)!))
      .toEqual({ _tag: 'Unsettled', task: taskKey, attempt: AttemptNumber.make(2) })
  })))),
)

test('projectTaskWords after picking up a crashed review return asks to observe the crashed attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, actor } = yield* reviewReturnedWorking(journal)
    const crashed = (yield* observeSession(journal, project, actor.key, 'Ended')).state
    const replaced = yield* withReplacementSender(journal, crashed)
    const picked = (yield* staffInput(journal, {
      ...line(taskKey), read: replaced.project.read, move: 'next', input: {},
    }, replaced.sender)).state
    expect(projectTaskWords(picked, picked.tasks.get(taskKey)!)).toContain('Observe what attempt 2 left')
  })))),
)

test('unsettledAttempt is undefined on a Sent task returned by tryAgain', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const retried = yield* tryAgainSent(journal)
    expect(unsettledAttempt(retried.tasks.get(taskKey)!)).toBeUndefined()
  })))),
)

test('attemptToDrop is undefined on a Sent task returned by tryAgain', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const retried = yield* tryAgainSent(journal)
    expect(attemptToDrop(retried, retried.tasks.get(taskKey)!)).toBeUndefined()
  })))),
)

test('dropRequiresFinding is false on a Sent task returned by tryAgain', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const retried = yield* tryAgainSent(journal)
    expect(dropRequiresFinding(retried, retried.tasks.get(taskKey)!)).toBe(false)
  })))),
)

test('projectTaskWords on a tryAgain Sent task shows Previous result without an observation notice', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const retried = yield* tryAgainSent(journal)
    const words = projectTaskWords(retried, retried.tasks.get(taskKey)!)
    expect(words).not.toContain('Observe what attempt')
    expect(words).toContain('Previous result: Result')
    expect(words).not.toContain('has no reported result')
  })))),
)

test('dropRequiresFinding is false on a Dropped task settled by its retained tryAgain result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dropped = yield* droppedTryAgainSent(journal)
    expect(dropRequiresFinding(dropped, dropped.tasks.get(taskKey)!)).toBe(false)
  })))),
)

test('taskDuty is None on a Dropped task settled by its retained tryAgain result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dropped = yield* droppedTryAgainSent(journal)
    expect(taskDuty(dropped.tasks.get(taskKey)!)).toBe('None')
  })))),
)

test('waitReason is Ready on a Dropped task settled by its retained tryAgain result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dropped = yield* droppedTryAgainSent(journal)
    expect(waitReason(dropped, dropped.tasks.get(taskKey)!)).toEqual({ _tag: 'Ready' })
  })))),
)

test('projectTaskWords on a Dropped task settled by its retained tryAgain result omits unsettle notices', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dropped = yield* droppedTryAgainSent(journal)
    const words = projectTaskWords(dropped, dropped.tasks.get(taskKey)!)
    expect(words).not.toContain('settles the drop')
    expect(words).not.toContain('has no reported result')
  })))),
)

test('waitOnProject returns Awaiting after dropping a sole tryAgain Sent task', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dropped = yield* droppedTryAgainSent(journal)
    const wait = yield* waitOnProject(journal, Effect.succeed(session.key), dropped.read)
    expect(wait.step).toEqual({ _tag: 'Awaiting' })
  })))),
)

test('attemptToDrop is undefined on a Raised task that retained its attempt result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raisedRetainedReview(journal)
    expect(attemptToDrop(raised, raised.tasks.get(taskKey)!)).toBeUndefined()
  })))),
)

test('dropRequiresFinding is false on a Raised task that retained its attempt result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raisedRetainedReview(journal)
    expect(dropRequiresFinding(raised, raised.tasks.get(taskKey)!)).toBe(false)
  })))),
)

test('projectTaskWords on a brief-corrected Sent task after a NoResult raise opens with the observation notice', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const raised = (yield* staffInput(journal, {
      ...line(taskKey), read: working.read, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] },
    })).state
    const corrected = (yield* ownerInput(journal, {
      ...line(taskKey), read: raised.read, move: 'back',
      input: {
        summary: { lead: 'Do the smaller corrected task.', points: ['It fits one attempt.'] },
        brief: 'Do the smaller corrected task', why: 'Cut the work to one attempt.',
      },
    })).state
    const words = projectTaskWords(corrected, corrected.tasks.get(taskKey)!)
    expect(words.startsWith('Observe what attempt 1 left and report it.')).toBe(true)
    expect(words).toContain('has no reported result; it stays unsettled')
  })))),
)

test('projectTaskWords on a re-split started parent opens with the observation notice', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { split } = yield* resplitRaisedTask(journal)
    expect(projectTaskWords(split, split.tasks.get(taskKey)!).startsWith('Observe what attempt 1 left and report it.'))
      .toBe(true)
  })))),
)

test('projectTaskWords on a child of a re-split started attempt names the parent’s unsettled attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { split, left } = yield* resplitRaisedTask(journal)
    expect(projectTaskWords(split, split.tasks.get(left)!))
      .toContain(`Observe what attempt 1 of ${taskKey} left and report it.`)
  })))),
)

test('unsettledAttempt is undefined while a Working drop request is in Requested', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first } = yield* requestedDropPair(journal)
    expect(unsettledAttempt(project.tasks.get(first)!)).toBeUndefined()
  })))),
)

test('observationWaits is empty on a Serial Finished successor while its predecessor is in Requested', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, second } = yield* requestedDropPair(journal)
    expect(observationWaits(project, project.tasks.get(second)!)).toEqual([])
  })))),
)

test('observationWaits stays empty on a Serial Finished successor after a Working drop confirms with a finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first, second, actor } = yield* requestedDropPair(journal)
    const dropped = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1, found: finding('NotStarted') },
    }, actor)).state
    expect(observationWaits(dropped, dropped.tasks.get(second)!)).toEqual([])
  })))),
)

test('taskAdmission is Ready on a Serial Finished successor after a Working drop confirms with a finding', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first, second, actor } = yield* requestedDropPair(journal)
    const dropped = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'stopped',
      input: { _tag: 'Work', attempt: 1, found: finding('NotStarted') },
    }, actor)).state
    expect(taskAdmission(dropped, dropped.tasks.get(second)!, dropped.read)).toBe('Ready')
  })))),
)

test('attemptToDrop names the started attempt on a ReadyToReview task', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first } = yield* readyToReviewPair(journal)
    expect(attemptToDrop(project, project.tasks.get(first)!)).toBe(AttemptNumber.make(1))
  })))),
)

test('dropRequiresFinding is true on a ReadyToReview task', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first } = yield* readyToReviewPair(journal)
    expect(dropRequiresFinding(project, project.tasks.get(first)!)).toBe(true)
  })))),
)

test('dropping a ReadyToReview predecessor with a finding leaves observationWaits empty on its Serial Finished successor', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { project, first, second, actor } = yield* readyToReviewPair(journal)
    const dropped = (yield* staffInput(journal, {
      ...line(first), read: project.read, move: 'drop',
      input: { why: 'The observation is enough.', found: finding('Finished') },
    }, actor)).state
    expect(unsettledAttempt(dropped.tasks.get(first)!)).toBeUndefined()
    expect(observationWaits(dropped, dropped.tasks.get(second)!)).toEqual([])
  })))),
)

test('inheritedAttempt reaches a grandchild of a re-split raised attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { nested, deep } = yield* resplitGrandchildTask(journal)
    expect(inheritedAttempt(nested, nested.tasks.get(deep)!))
      .toMatchObject({ attempt: AttemptNumber.make(1), task: { key: taskKey } })
  })))),
)

test('projectTaskWords on a grandchild of a re-split raised attempt names the ancestor’s unsettled attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { nested, deep } = yield* resplitGrandchildTask(journal)
    expect(projectTaskWords(nested, nested.tasks.get(deep)!))
      .toContain(`Observe what attempt 1 of ${taskKey} left and report it.`)
  })))),
)

test('attemptToObserve keeps the ancestor’s unsettled attempt when a grandchild starts Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { nested, deep, actor } = yield* resplitGrandchildTask(journal)
    const picked = (yield* staffInput(journal, { ...line(deep), read: nested.read, move: 'next', input: {} }, actor)).state
    expect(attemptToObserve(picked, picked.tasks.get(deep)!)).toBe(AttemptNumber.make(1))
  })))),
)
