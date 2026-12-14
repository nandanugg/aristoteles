import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, QuestionKey, ReadPosition, StaffSessionKey, TaskKey, staffOfSession, subagentCapacity, taskReviewCriteria,
  type Project, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { continueFolded, fold, foldWithHistory, historyOf } from '../../../state/project.ts'
import { currentCollectedFiles } from '../../../state/parent-review.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, send, taskKey } from '../../../../src/store/task.probe.ts'

// The Codex Brief-1 probes, inverted: each test now asserts the fixed behaviour.
const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const piece = TaskKey.make('task:serial-piece')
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
const deleted = (previousContents: string, changed: number, path = shared) => ({
  path, image: { _tag: 'Deleted' as const, previousContents }, changed: [{ first: changed, last: changed }],
})
type TestFile = ReturnType<typeof file> | ReturnType<typeof deleted>
const quote = (line: number, contents: string, path = shared) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})

const begin = (journal: Journal, project: Project, key: typeof TaskKey.Type, live = session) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)
const report = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: TestFile,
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

const finish = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: TestFile,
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

const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined

test('B2: the same journal suffix projects the same result from the fold it built', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const prepared = yield* prepare(journal, initial)
    const repaired = yield* finish(journal, prepared.state, first, file('A1\nFACT\nC1repair', 3), quote(3, 'C1repair'))
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const prefix = events.filter((event) => event.number < repaired.event.number)
    const folded = Result.getOrThrow(foldWithHistory(prefix, null, journalGuidance(journal).snapshot()))
    const suffix = [repaired.event, ...repaired.following]
    const correct = Result.getOrThrow(continueFolded(suffix, folded)).state
    expect(correct).toEqual(repaired.state)
    // A base assembled outside the fold is refused, so a caller's Done map cannot steer the suffix.
    const copied = { ...folded.history }
    expect(copied.completed.size).toBe(folded.history.completed.size)
    expect(copied.meter.spent).toBe(folded.history.meter.spent)
    expect(copied.guidance).toBe(folded.history.guidance)
    const tampered = { state: folded.state, history: copied }
    expect(continueFolded(suffix, tampered)).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))))

for (const availability of ['Paused', 'Ended'] as const) test('B5: an ordinary break is accepted when the executor is ' + availability, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const forward = yield* finish(journal, opened.state, first, file('A1\nFACT', 1), quote(1, 'A1'))
    const working = yield* begin(journal, forward.state, second, opened.worker)
    const written = yield* report(journal, working.state, second, file('B1\nFACT', 1), 1, opened.worker)
    const ready = yield* recordTaskCommands(journal, second, written.state.read, [])
    const reviewer = yield* assigned(journal, ready.state, second)
    const observed = yield* observeSession(journal, reviewer, opened.worker.key, availability)
    const holds = quoted(observed.state, second, quote(1, 'B1'))
    const breaks = { ...holds, outcomes: holds.outcomes.map((outcome) => ({ ...outcome, _tag: 'Breaks' })) }
    const returned = yield* reviewed(journal, observed.state, second, breaks)
    if (availability === 'Paused')
      expect(returned.state.tasks.get(second)?.phase).toMatchObject({
        _tag: 'Working', attempt: { number: 1, feedback: { _tag: 'Review' } },
      })
    else
      expect(returned.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
  })))))

test('B6: a partial overlap refuses instead of dropping the earlier part’s other line', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const earlier = { ...file('OLD\nKEPT\nTHIRD', 1), changed: [{ first: 1, last: 2 }] }
    const a = yield* finish(journal, initial, first, earlier, quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, file('NEW\nLOST\nTHIRD', 1), quote(1, 'NEW'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = currentCollectedFiles(reviewer, yield* historyAt(journal), collection)
    expect(whole).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const evidence = { ...quote(1, 'NEW'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(reviewer.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
  })))))

test('B6: two Independent writers that change one line differently are refused instead of the later Done winning', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [])
    const a = yield* finish(journal, initial, first, file('OLD\nFACT', 1), quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, file('NEW\nFACT', 1), quote(1, 'NEW'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = currentCollectedFiles(reviewer, yield* historyAt(journal), collection)
    expect(whole).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    if (whole._tag === 'Failure') expect(whole.failure.why).toContain('Write each changed line by one part')
    const evidence = { ...quote(1, 'NEW'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(reviewer)
  })))))

for (const [label, earlier, later, image] of [
  ['a later deletion', file('OLD\nKEPT', 1), deleted('NEW\nKEPT', 2), { _tag: 'Deleted', previousContents: 'OLD\nKEPT' }],
  ['a later present image', deleted('OLD\nKEPT', 1), file('NEW\nKEPT', 2), { _tag: 'Present', contents: 'OLD\nKEPT' }],
] as const) test('B6: a composed file takes its image from ' + label + ', not the first', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [])
    const a = yield* finish(journal, initial, first, earlier, quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, later, quote(2, 'KEPT'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = Result.getOrThrow(currentCollectedFiles(reviewer, yield* historyAt(journal), collection))
    expect([...whole.values()][0]!.file).toMatchObject({ image })
  })))))

test('B8: a sourced superseded break returns the current line owner', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const a = yield* finish(journal, initial, first, file('OLD\nFACT', 1), quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, file('NEW\nFACT', 1), quote(1, 'NEW'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = Result.getOrThrow(currentCollectedFiles(reviewer, yield* historyAt(journal), collection))
    expect([...whole.values()][0]!.writers.values().next().value).toEqual([{ task: second, doneIn: b.event.number }])
    const evidence = { ...quote(1, 'OLD'), source: { _tag: 'Part', task: first, doneIn: a.event.number } }
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence, 'Breaks'))
    expect(returned.following).toMatchObject([{ line: 'Task', key: second, move: 'back', input: { _tag: 'Break' } }])
    expect(returned.state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(returned.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
  })))))

test('B9: dropping a parent drops a current Done part’s open question in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const a = yield* finish(journal, initial, first, file('A1', 1, 'a.txt'), quote(1, 'A1', 'a.txt'))
    const b = yield* finish(journal, a.state, second, file('B1', 1, 'b.txt'), quote(1, 'B1', 'b.txt'))
    const question = yield* staffInput(journal, {
      line: 'Question', owner: { _tag: 'Task', key: first }, key: QuestionKey.make('question:child'),
      read: b.state.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'Should the parent finish?', expects: { _tag: 'ShortAnswer' } },
    })
    const drop = yield* ownerInput(journal, {
      ...taskLine(taskKey), read: question.state.read, move: 'drop',
      input: { why: 'The finished parts are sufficient and the parent can be retired.' },
    })
    expect(drop.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
    expect(drop.following).toMatchObject([{
      line: 'Question', key: QuestionKey.make('question:child'), from: 'Open', move: 'drop',
    }])
    expect(drop.state.tasks.get(first)?.questions.get(QuestionKey.make('question:child'))?.state._tag).toBe('Dropped')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(drop.state)
  })))))

test('B5: a Done return joins the queue and a full staff refuses the pickup', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const a = yield* finish(journal, opened.state, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
    const picked = yield* startChild(journal, a.state, second, opened.worker, 'Work')
    const b = yield* finish(journal, picked.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'), opened.worker)
    const unrelated = yield* send(journal, b.state.read, piece, maker)
    const busy = yield* startChild(journal, unrelated.state, piece, opened.worker, 'Work')
    const freedStaff = staffOfSession(busy.state, opened.worker)!
    expect(freedStaff.subagents._tag === 'Present' && Number(subagentCapacity(busy.state, freedStaff).usedSubagents) === Number(freedStaff.subagents.count)).toBe(true)
    const paused = yield* observeSession(journal, busy.state, opened.worker.key, 'Paused')
    const review = yield* assigned(journal, paused.state, taskKey)
    const evidence = { ...quote(1, 'B1'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const returned = yield* reviewed(journal, review, taskKey, rootFacts(review, evidence, 'Breaks'))
    expect(returned.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    expect(Number(subagentCapacity(returned.state, staffOfSession(returned.state, opened.worker)!).usedSubagents)).toBe(1)
    const reset = (yield* observeSession(journal, returned.state, opened.worker.key, 'Live')).state
    const refused = yield* Effect.result(startChild(journal, reset, second, opened.worker, 'Work'))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
  })))))

test('B8: an unsourced quote owned by a nested serial part returns the direct part and then its own part', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const a = yield* finish(journal, initial, first, file('A1\nFACT', 1), quote(1, 'A1'))
    const nested = yield* staffInput(journal, {
      ...taskLine(second), read: a.state.read, move: 'split', input: split(part(piece)),
    })
    const c = yield* finish(journal, nested.state, piece, file('NEW\nFACT', 1), quote(1, 'NEW'))
    const middleReview = yield* assigned(journal, c.state, second)
    const middle = yield* reviewed(journal, middleReview, second, quoted(middleReview, second,
      { ...quote(1, 'NEW'), source: { _tag: 'Part', task: piece, doneIn: c.event.number } }))
    const reviewer = yield* assigned(journal, middle.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = Result.getOrThrow(currentCollectedFiles(reviewer, yield* historyAt(journal), collection))
    expect([...whole.values()][0]!.owners.values().next().value).toEqual([{ task: piece, doneIn: c.event.number }])
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(reviewer, quote(1, 'NEW'), 'Breaks'))
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move])).toEqual([
      [second, 'Done', 'back'], [piece, 'Done', 'back'],
    ])
    expect(returned.state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(returned.state.tasks.get(second)?.phase._tag).toBe('Split')
    expect(returned.state.tasks.get(piece)?.phase._tag).toBe('Sent')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))
