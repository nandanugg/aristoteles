import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, ReadPosition, StaffSessionKey, TaskKey, staffedIn, taskReviewCriteria,
  type Project, type Task,
} from '../../../schema/project.ts'
import type { Committed, Journal } from '../../../services/project.ts'
import { applyEvent, fold, historyOf } from '../../../state/project.ts'
import { resolveResult, reusable } from '../../../state/parent-review.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, send, taskKey } from '../../../../src/store/task.probe.ts'
import { openPageProject } from '../../../../adapters/web/app/project-state.ts'
import { projectSnapshot } from '../../../../adapters/web/project.ts'
import { readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const piece = TaskKey.make('task:serial-piece')
const otherPiece = TaskKey.make('task:serial-other')
const workerKey = StaffSessionKey.make('session:2')
const shared = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})
const pairedDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Write the first part', role: host.key },
    { name: 'Begin the handoff', role: maker.key },
    { name: 'Finish the handoff', role: maker.key },
  ]),
})

const part = (
  task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = [], stage = 'Write the first part',
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage, order: after.length
    ? { _tag: 'Serial' as const, after: after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const split = (...parts: ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const file = (contents: string, changed: number, path = shared) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const quote = (line: number, contents: string, path = shared) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})

const begin = (journal: Journal, project: Project, key: typeof TaskKey.Type, live = session) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)
const report = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>,
  attempt: number, live = session,
) => staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {
  attempt, answer: 'Checked result', files: [result],
} }, live)
const assigned = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
const reviewed = (journal: Journal, project: Project, key: typeof TaskKey.Type, facts: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )

const quoted = (project: Project, key: typeof TaskKey.Type, evidence: unknown) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds' as const, criterion, evidence }
      : { _tag: 'Holds' as const, criterion, evidence }),
  findings: [],
})
const rootFacts = (project: Project, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(taskKey)!).map((criterion) => ({
    _tag: verdict, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence,
  })),
  findings: [],
})

// Work the part to the requested image and close its review with a fact it holds.
const finish = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>,
  evidence: unknown, live = session,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project : (yield* begin(journal, project, key, live)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* report(journal, working, key, result, current.attempt.number, live)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assigned(journal, ready.state, key)
  const completed = yield* reviewed(journal, reviewer, key, quoted(reviewer, key, evidence))
  return { ...completed, before: reviewer }
})

const openSerial = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, serialDirection))).state
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition',
    partition: split(part(first), part(second, after)),
  } })
  return root.state
})

const openHandoff = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const active = (yield* startWork(journal, yield* activateTasks(journal, staffed, pairedDirection))).state
  const live = (yield* launchStaff(journal, active, 1, 2)).state
  const worker = live.sessions.get(workerKey)
  if (worker?._tag !== 'Live') throw new Error('Expected the maker session')
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition',
    partition: split(part(first), part(second, after, 'Begin the handoff')),
  } })
  return { state: root.state, worker }
})

// The first part lands, the later part lands on the first result, then a review returns the first.
const prepare = (journal: Journal, splitState: Project, live = session) => Effect.gen(function* () {
  const doneFirst = yield* finish(journal, splitState, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
  const firstReference = { task: first, doneIn: doneFirst.event.number }
  const doneLater = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'), live)
  const laterReference = { task: second, doneIn: doneLater.event.number }
  const reviewer = yield* assigned(journal, doneLater.state, taskKey)
  const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(
    reviewer, { ...quote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
  return { state: returned.state, following: returned.following, firstReference, laterReference }
})

const repaired = {
  Unrelated: file('B1\nFACT\nC1repair', 3),
  SameLine: file('A1rep\nFACT\nC1', 1),
  ChangedFact: file('B1\nOVER\nC1', 2),
} as const
const repairedEvidence = {
  Unrelated: quote(1, 'B1'),
  SameLine: quote(1, 'A1rep'),
  ChangedFact: quote(1, 'B1'),
} as const
const repairFirst = (journal: Journal, state: Project, repair: keyof typeof repaired) =>
  finish(journal, state, first, repaired[repair], repairedEvidence[repair])

const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined
const laterPhase = (state: Project, key: typeof TaskKey.Type) => state.tasks.get(key)?.phase


test('an unrelated repair reuses the later serial result and the parent reviews the reassembled whole', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [first])
    const prepared = yield* prepare(journal, splitState)
    expect(prepared.following).toMatchObject([{ ...taskLine(first), from: 'Done', move: 'back' }])

    const repeated = yield* repairFirst(journal, prepared.state, 'Unrelated')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[taskKey, 'Split', 'next'], [taskKey, 'ReadyToReview', 'next']])
    const history = yield* historyAt(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(laterPhase(decided, second)).toEqual(laterPhase(prepared.state, second))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(second)!)).toBe('Reuse')
    const collection = collectionOf(repeated.state.tasks.get(taskKey)!.phase)!
    expect(collection.results).toEqual([
      { task: first, doneIn: repeated.event.number }, prepared.laterReference,
    ])
    expect(resolveResult(repeated.state, history, collection.results[0]!)?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: 'B1\nFACT\nC1repair' }, changed: [{ first: 3, last: 3 }] }],
    })
    expect(repeated.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', result: { _tag: 'CollectedResults', results: collection.results },
    })
    // A return is not accepted when the predicate reuses the later result.
    expect(applyEvent(repeated.state, { ...taskLine(second), from: 'Done', move: 'back', input: {
      _tag: 'Reuse', repaired: first, doneIn: repeated.event.number,
    },      actor: { _tag: 'Human' }, number: EventNumber.make(repeated.state.read + 1), read: repeated.state.read,
      at: repeated.event.at }, history)).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })

    // The parent still reviews the whole: the repaired first result and the reused later result.
    const reviewer = yield* assigned(journal, repeated.state, taskKey)
    const evidence = { ...quote(3, 'C1repair'), source: { _tag: 'Part', ...collection.results[0] } }
    const closed = yield* reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence))
    expect(closed.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(closed.state)
  })))))

test('a repair that leaves the later text at its line reuses the later result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [first])
    const prepared = yield* prepare(journal, splitState)
    const repeated = yield* finish(journal, prepared.state, first, file('A1\nFACT\nC1repair', 3), quote(3, 'C1repair'))
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[taskKey, 'Split', 'next'], [taskKey, 'ReadyToReview', 'next']])
    expect(laterPhase(repeated.state, second)?._tag).toBe('Done')
  })))))

for (const repair of ['SameLine', 'ChangedFact'] as const) test('a repair that replaces the reviewed basis returns the later part — ' + repair, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [first])
    const prepared = yield* prepare(journal, splitState)
    const before = laterPhase(prepared.state, second)
    const retries = prepared.state.tasks.get(second)!.retryCount
    const pinned = prepared.state.tasks.get(taskKey)!.direction

    const repeated = yield* repairFirst(journal, prepared.state, repair)
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[second, 'Done', 'back']])
    const history = yield* historyAt(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(laterPhase(decided, second)).toEqual(before)
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(second)!)).toBe('ReviewAgain')
    expect(repeated.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
    expect(laterPhase(repeated.state, second)).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'None' },
    })
    expect(repeated.state.tasks.get(second)!.retryCount).toBe(retries)
    expect(repeated.state.tasks.get(second)!.direction).toEqual(pinned)
    // The exact earlier result stays resolvable after the repair and the return.
    expect(resolveResult(repeated.state, history, prepared.firstReference)?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: 'A1\nFACT\nC1' } }],
    })

    // The later part reworks on the repaired image and its fresh Done re-triggers collection.
    const reworked = repair === 'SameLine' ? file('B2\nFACT\nC1', 1) : file('B2\nOVER\nC1', 1)
    const evidence = repair === 'SameLine' ? quote(2, 'FACT') : quote(2, 'OVER')
    const fresh = yield* finish(journal, repeated.state, second, reworked, evidence)
    expect(fresh.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Done' })
    expect(Number(fresh.state.tasks.get(second)!.changedIn)).toBeGreaterThan(Number(repeated.event.number))
    const collection = collectionOf(fresh.state.tasks.get(taskKey)!.phase)!
    expect(collection.results).toEqual([
      { task: first, doneIn: repeated.event.number },
      { task: second, doneIn: fresh.event.number },
    ])
    expect(reusable(fresh.state, yield* historyAt(journal), fresh.state.tasks.get(taskKey)!, fresh.state.tasks.get(second)!)).toBe('Reuse')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(fresh.state)
  })))))

test('an independent later part is reused when the earlier part repairs the same line', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [])
    const prepared = yield* prepare(journal, splitState)
    const repeated = yield* repairFirst(journal, prepared.state, 'SameLine')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[taskKey, 'Split', 'next'], [taskKey, 'ReadyToReview', 'next']])
    expect(laterPhase(repeated.state, second)).toEqual(laterPhase(prepared.state, second))
    const collection = collectionOf(repeated.state.tasks.get(taskKey)!.phase)!
    expect(collection.results).toEqual([{ task: first, doneIn: repeated.event.number }, prepared.laterReference])
    const history = yield* historyAt(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(second)!)).toBe('Reuse')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(repeated.state)
  })))))

test('an ended later session falls back to Sent for the prerequisite recheck', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const prepared = yield* prepare(journal, opened.state, opened.worker)
    const retries = prepared.state.tasks.get(second)!.retryCount
    const pinned = prepared.state.tasks.get(taskKey)!.direction
    const ended = (yield* observeSession(journal, prepared.state, workerKey, 'Ended')).state
    expect(laterPhase(ended, second)?._tag).toBe('Done')

    const repeated = yield* repairFirst(journal, ended, 'SameLine')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[second, 'Done', 'back']])
    expect(laterPhase(repeated.state, second)).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'None' } })
    expect(repeated.state.tasks.get(second)!.retryCount).toBe(retries)
    expect(repeated.state.tasks.get(second)!.direction).toEqual(pinned)
    const history = yield* historyAt(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(second)!)).toBe('ReviewAgain')
  })))))

test('a later parent part returns to Split and collects its own parts again', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const branch = yield* staffInput(journal, { ...taskLine(second), read: opened.state.read, move: 'split',
      input: split(part(piece, [], 'Begin the handoff'), part(otherPiece, [], 'Begin the handoff')) })
    let state = branch.state
    const doneFirst = yield* finish(journal, state, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
    const firstReference = { task: first, doneIn: doneFirst.event.number }
    state = doneFirst.state
    expectConsistent(state)
    const donePiece = yield* finish(journal, state, piece, file('P\nFACT\nC1', 1), quote(2, 'FACT'), opened.worker)
    const pieceReference = { task: piece, doneIn: donePiece.event.number }
    state = donePiece.state
    expectConsistent(state)
    const doneOther = yield* finish(journal, state, otherPiece, file('O\nFACT', 1, 'other.txt'), quote(2, 'FACT', 'other.txt'), opened.worker)
    const otherReference = { task: otherPiece, doneIn: doneOther.event.number }
    state = doneOther.state
    expectConsistent(state)
    // The later parent part finishes its own segment, then the root collects and returns the first part.
    const segment = yield* assigned(journal, state, second)
    const segmentEvidence = { ...quote(1, 'P'), source: { _tag: 'Part', ...pieceReference } }
    const segmentDone = yield* reviewed(journal, segment, second, quoted(segment, second, segmentEvidence))
    state = segmentDone.state
    expectConsistent(state)
    expect(laterPhase(state, second)?._tag).toBe('Done')
    const rootReviewer = yield* assigned(journal, state, taskKey)
    const returned = yield* reviewed(journal, rootReviewer, taskKey, rootFacts(
      rootReviewer, { ...quote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
    state = returned.state
    expectConsistent(state)
    expect(laterPhase(state, second)).toMatchObject({ _tag: 'Done', result: { _tag: 'CollectedResults' } })

    // The first part repairs the line the piece also wrote. The later parent part is returned.
    const repeated = yield* repairFirst(journal, state, 'SameLine')
    expect(repeated.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move])).toEqual([
      [second, 'Done', 'back'],
      [second, 'Split', 'next'],
      [second, 'ReadyToReview', 'next'],
    ])
    expect(repeated.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
    expect(laterPhase(repeated.state, second)).toMatchObject({
      _tag: 'Reviewing', result: { _tag: 'CollectedResults', results: [pieceReference, otherReference] },
    })
    const collection = laterPhase(repeated.state, second)
    if (collection?._tag !== 'Reviewing' || collection.result._tag !== 'CollectedResults')
      throw new Error('Expected the later parent collection')
    expect(collection.result.feedback).toEqual({ _tag: 'None' })
    const history = yield* historyAt(journal)
    const decided = Result.getOrThrow(applyEvent(repeated.before, repeated.event, history))
    expect(reusable(decided, history, decided.tasks.get(taskKey)!, decided.tasks.get(second)!)).toBe('ReviewAgain')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(repeated.state)
  })))))

test('a report with only empty file contents is refused before a review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [first])
    const working = yield* begin(journal, splitState, first)
    const refused = yield* Effect.result(report(journal, working.state, first,
      { path: shared, image: { _tag: 'Present' as const, contents: '' }, changed: [] }, 1))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(working.state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Working' })
    expect(yield* journal.eventsAfter(working.state.read)).toEqual([])
  })))))

test('a Done return waits in the queue after a break and resumes on pickup', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const doneFirst = yield* finish(journal, opened.state, first, file('A1\nFACT\nC1', 1), quote(1, 'A1'))
    const doneSecond = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(1, 'B1'), opened.worker)
    const secondReference = { task: second, doneIn: doneSecond.event.number }
    const reviewer = yield* assigned(journal, doneSecond.state, taskKey)
    const paused = (yield* observeSession(journal, reviewer, workerKey, 'Paused')).state
    const returned = yield* reviewed(journal, paused, taskKey, rootFacts(
      paused, { ...quote(1, 'B1'), source: { _tag: 'Part', ...secondReference } }, 'Breaks'))
    expect(returned.following).toMatchObject([{ ...taskLine(second), from: 'Done', move: 'back',
      input: { _tag: 'Break' } }])
    expect(laterPhase(returned.state, second)).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'Review' },
    })
    // The break's own event carries the scoped citations.
    const returnedEvent = returned.following[0]
    if (returnedEvent?.line !== 'Task' || returnedEvent.move !== 'back' ||
        !('_tag' in returnedEvent.input) || returnedEvent.input._tag !== 'Break')
      throw new Error('Expected the part’s own break event')
    expect(returnedEvent.input.breaks[0]).toMatchObject({ evidence: { source: { _tag: 'Part', ...secondReference } } })
    // The reset makes the session live again; the returned part is still in the queue and a
    // pickup starts its fresh attempt from the previous result and the feedback.
    const reset = (yield* observeSession(journal, returned.state, workerKey, 'Live')).state
    const picked = (yield* begin(journal, reset, second, opened.worker)).state
    expect(laterPhase(picked, second)).toMatchObject({ _tag: 'Working', attempt: { number: 2, actor: { key: workerKey } } })
    const continued = yield* finish(journal, picked, second, file('B2\nFACT\nC1', 1), quote(1, 'B2'), opened.worker)
    expect(laterPhase(continued.state, second)).toMatchObject({ _tag: 'Done' })
    const secondPhase = continued.state.tasks.get(second)!.phase
    if (secondPhase._tag !== 'Done' || secondPhase.result._tag !== 'Attempt') throw new Error('Expected the second result')
    expect(Number(secondPhase.result.attempt.number)).toBe(2)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(continued.state)
  })))))

const executorCheck = 'parentReturnsExecutor'
for (const kind of ['success', 'fault', 'mutant'] as const) test('return executor witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const trace = readTrace(join(import.meta.dir, 'traces', executorCheck + '-' + kind + '.itf.json.gz'), executorCheck, kind)
    const action = trace.states.find((step) => step.action === 'back')
    const pickup = trace.states.find((step) => step.action === 'pickup')
    if (!action) throw new Error('Expected the return step in the model')
    const session = tagOf(action.state.session)
    const slot = tagOf(action.state.slot)
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const doneFirst = yield* finish(journal, opened.state, first, file('A1\nFACT\nC1', 1), quote(1, 'A1'))
    const doneSecond = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(1, 'B1'), opened.worker)
    const secondReference = { task: second, doneIn: doneSecond.event.number }
    let state = doneSecond.state
    // A full slot means another subagent holds the role's single slot at pickup time.
    if (slot === 'Full') {
      const sentPiece = yield* send(journal, state.read, piece, maker)
      state = (yield* startChild(journal, sentPiece.state, piece, opened.worker, 'Work')).state
      expectConsistent(state)
    }
    if (session !== 'Live') state = (yield* observeSession(journal, state, workerKey, session as 'Paused' | 'Ended')).state
    const reviewer = yield* assigned(journal, state, taskKey)
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(
      reviewer, { ...quote(1, 'B1'), source: { _tag: 'Part', ...secondReference } }, 'Breaks'))
    const actual = laterPhase(returned.state, second)
    // A Done return joins the queue whatever the old session state; the mutant resumes a
    // paused part directly, which the production guard refuses.
    expect(tagOf(action.state.phase)).toBe(kind === 'mutant' ? 'Working' : 'Sent')
    expect(actual).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    let final = returned.state
    if (pickup) {
      // Pickup from the queue needs a live session serving the role and a free slot.
      let queue = returned.state
      let live = opened.worker
      if (session === 'Ended') {
        const freshKey = StaffSessionKey.make('session:3')
        const fresh = yield* startSession(journal, queue, {
          key: freshKey, staff: opened.worker.staff, address: opened.worker.address, staffedIn: staffedIn(queue),
        })
        queue = fresh.state
        live = fresh.state.sessions.get(freshKey) as typeof opened.worker
      } else if (session === 'Paused') {
        queue = (yield* observeSession(journal, queue, workerKey, 'Live')).state
        live = queue.sessions.get(workerKey) as typeof opened.worker
      }
      const picked = yield* Effect.result(startChild(journal, queue, second, live, 'Work'))
      if (slot === 'Full') {
        expect(picked).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
        expect(laterPhase(queue, second)).toMatchObject({ _tag: 'Sent' })
        final = queue
      } else {
        final = Result.getOrThrow(picked).state
        expect(laterPhase(final, second)).toMatchObject({ _tag: 'Working' })
      }
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(final)
  })))))

const variants = {
  Unrelated: { result: repaired.Unrelated, evidence: repairedEvidence.Unrelated },
  SameLine: { result: repaired.SameLine, evidence: repairedEvidence.SameLine },
  ChangedFact: { result: repaired.ChangedFact, evidence: repairedEvidence.ChangedFact },
} as const
const reworked = { SameLine: file('B2\nFACT\nC1', 1), ChangedFact: file('B2\nOVER\nC1', 1) } as const
const reworkedEvidence = { SameLine: quote(2, 'FACT'), ChangedFact: quote(2, 'OVER') } as const
const variant = (value: string) => {
  const name = value as keyof typeof variants
  if (!(name in variants)) throw new Error('Unexpected repair variant: ' + value)
  return variants[name]
}
const tagOf = (value: unknown): string =>
  typeof value === 'string' ? value : String(record(value as never).tag)
const modelReference = (value: unknown, firstDone: typeof EventNumber.Type, firstRepaired: typeof EventNumber.Type, laterDone: typeof EventNumber.Type, laterReviewed: typeof EventNumber.Type) => {
  const reference = record(value as never)
  const doneIn = tagOf(reference.doneIn)
  return {
    task: reference.task === 'First' ? first : second,
    doneIn: doneIn === 'FirstDone' ? firstDone
      : doneIn === 'FirstRepaired' ? firstRepaired
      : doneIn === 'SecondDone' ? laterDone : laterReviewed,
  }
}
const modelParent = (state: Readonly<Record<string, unknown>>) => {
  if (typeof state.parent === 'string') return { tag: state.parent, value: undefined }
  const parent = record(state.parent as never)
  return { tag: String(parent.tag), value: parent.value }
}

for (const check of ['serialReuse', 'serialReuseFacts'] as const) for (const kind of ['success', 'fault', 'mutant'] as const) test(check + ' witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const initial = trace.states[0]!.state
    const edge = tagOf(initial.edge)
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, edge === 'Independent' ? [] : [first])
    const prepared = yield* prepare(journal, splitState)
    const firstDone = prepared.firstReference.doneIn
    const laterDone = prepared.laterReference.doneIn
    let state = prepared.state
    let firstRepaired = firstDone
    let laterReviewed = laterDone
    let blocked = false
    let decisions = 0
    let repairFollowing: Committed['following'] = []
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      const modeled = step.state
      if (step.action === 'back') {
        expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
        expect(laterPhase(state, first)).toMatchObject({ _tag: 'Sent' })
        expectConsistent(state)
        continue
      }
      if (step.action === 'repair') {
        const repair = tagOf(modeled.repair)
        const chosen = variant(repair)
        const repeated = yield* finish(journal, state, first, chosen.result, chosen.evidence)
        firstRepaired = repeated.event.number
        repairFollowing = repeated.following
        state = repeated.state
        expectConsistent(state)
        continue
      }
      if (step.action === 'collect') {
        const collection = collectionOf(state.tasks.get(taskKey)!.phase)!
        expect(collection.results).toEqual([prepared.firstReference, prepared.laterReference])
        expectConsistent(state)
        continue
      }
      if (step.action === 'reuse') {
        decisions++
        const parent = modelParent(modeled)
        const returned = parent.tag === 'Returned'
        const phase = laterPhase(state, second)
        if (kind === 'mutant') {
          // The mutant reuses a later result whose checked basis changed; the journal returns it.
          expect(returned).toBe(false)
          expect(phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'None' } })
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
          expectConsistent(state)
          blocked = true
          break
        }
        if (returned) {
          // The part's own event carries the repair that invalidated its reviewed basis.
          expect(parent.value).toMatchObject({ repaired: 'First', doneIn: 'FirstRepaired' })
          const event = repairFollowing[0]
          if (event?.line !== 'Task' || event.from !== 'Done' || event.move !== 'back' || event.input._tag !== 'Reuse')
            throw new Error('Expected the part’s own reuse return')
          expect(event.input).toEqual({ _tag: 'Reuse', repaired: first, doneIn: firstRepaired })
          expect(phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'None' } })
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
        } else {
          const references = (parent.value as readonly unknown[]).map((value) =>
            modelReference(value, firstDone, firstRepaired, laterDone, laterReviewed))
          expect([...collectionOf(state.tasks.get(taskKey)!.phase)!.results]).toEqual(references)
        }
        expectConsistent(state)
        continue
      }
      if (step.action === 'review') {
        const repair = tagOf(modeled.repair) as keyof typeof reworked
        const fresh = yield* finish(journal, state, second, reworked[repair], reworkedEvidence[repair])
        laterReviewed = fresh.event.number
        state = fresh.state
        expectConsistent(state)
        continue
      }
      if (step.action === 'again') {
        expect(collectionOf(state.tasks.get(taskKey)!.phase)!.results).toEqual([
          { task: first, doneIn: firstRepaired },
          { task: second, doneIn: laterReviewed },
        ])
        expectConsistent(state)
        continue
      }
      expectConsistent(state)
      throw new Error('Unexpected action from the model: ' + step.action)
    }
    expect(decisions).toBe(1)
    expect(blocked).toBe(kind === 'mutant')
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('a past Done result resolves from the journal after a later Done and a page reload', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [first])
    const prepared = yield* prepare(journal, splitState)
    const repaired = yield* repairFirst(journal, prepared.state, 'Unrelated')
    expect(repaired.state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Done' })
    expect(Number(repaired.state.tasks.get(first)!.changedIn)).toBeGreaterThan(Number(prepared.firstReference.doneIn))

    // The earlier Done keeps its own immutable result after the task is Done again.
    const history = yield* historyAt(journal)
    expect(history.completed.get(prepared.firstReference.doneIn)).toMatchObject({
      task: first, result: { result: { _tag: 'Attempt', files: [{ image: { contents: 'A1\nFACT\nC1' } }] } },
    })
    expect(resolveResult(repaired.state, history, prepared.firstReference)?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: 'A1\nFACT\nC1' } }],
    })
    expect(resolveResult(repaired.state, history, {
      task: first, doneIn: repaired.event.number,
    })?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: 'B1\nFACT\nC1repair' } }],
    })

    // A browser reload carries the same journal history with the projection.
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const restored = page.current()
    if (!restored) throw new Error('Expected the reloaded project')
    expect(resolveResult(restored, page.history(), prepared.firstReference)).toEqual(
      resolveResult(repaired.state, history, prepared.firstReference))
    expect(resolveResult(restored, page.history(), { task: first, doneIn: repaired.event.number })).toEqual(
      resolveResult(repaired.state, history, { task: first, doneIn: repaired.event.number }))
  })))),
)
