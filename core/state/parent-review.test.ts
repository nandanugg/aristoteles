import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { waitOnProject } from '../../adapters/cli/commands/project.ts'
import { liveTaskCommands } from '../../adapters/live/task-commands.ts'
import { projectTaskWords } from '../../adapters/words/project.ts'
import { Authority, recordObserved, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { observeSession, startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import { runTaskCommands } from '../effects/project-commands.ts'
import {
  CommandOutcome, Direction, EventNumber, PartResult, ProposalKey, Rationale, ReadPosition, StaffSessionKey,
  StoredEvent, TaskKey, fixDuty, parentOf, staffOfSession, subagentCapacity, taskCommandRules, taskMembership,
  taskPromptCriteria, taskReviewCriteria, type Project, type Task,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { noHistory } from './history.ts'
import { collectedReview, currentCollectedFiles, resolveResult } from './parent-review.ts'
import { applyEvent, fold, historyOf } from './project.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection, reviewAs, send, taskKey } from '../../src/store/task.probe.ts'

type TaskFields = Omit<Task, 'work' | 'phase'>
type Work<Tag extends Task['work']['_tag']> = Extract<Task['work'], { _tag: Tag }>
type Phase<Tag extends Task['phase']['_tag']> = Extract<Task['phase'], { _tag: Tag }>
type Pair<WorkTag extends Task['work']['_tag'], TaskPhase> = TaskFields & { work: Work<WorkTag>; phase: TaskPhase }
type Checked<Variant extends Task> = Variant

export type ValidTaskVariants = [Checked<Pair<'Leaf', Phase<'Working'>>>, Checked<Pair<'Parent', Phase<'Split'>>>]

// @ts-expect-error A split task has an owning partition.
export type SplitLeaf = Checked<Pair<'Leaf', Phase<'Split'>>>
// @ts-expect-error A partitioned task cannot begin a direct attempt.
export type WorkingParent = Checked<Pair<'Parent', Phase<'Working'>>>
// @ts-expect-error A leaf's completed result comes from its attempt.
export type LeafWithCollectedResults = Checked<Pair<'Leaf', Extract<Phase<'Done'>, { result: { _tag: 'CollectedResults' } }>>>
// @ts-expect-error A parent's completed result comes from its partition.
export type ParentWithAttempt = Checked<Pair<'Parent', Extract<Phase<'Done'>, { result: { _tag: 'Attempt' } }>>>

const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const piece = TaskKey.make('task:nested-piece')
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
  labels: [], artifact: { _tag: 'None' as const }, stage, order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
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
const assigned = (journal: Journal, project: Project, key: typeof TaskKey.Type) => {
  const phase = project.tasks.get(key)?.phase
  // A hosted reviewer with subagents may already have the review dispatch it collected.
  if (phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') return Effect.succeed(project)
  return Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
}
const reviewed = (journal: Journal, project: Project, key: typeof TaskKey.Type, facts: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )

const quoted = (project: Project, key: typeof TaskKey.Type, evidence: unknown) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: 'Holds' as const, criterion, evidence })),
  findings: [],
})
const rootFacts = (project: Project, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(taskKey)!).map((criterion) =>
    ({ _tag: verdict, criterion, evidence })),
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
  const active = yield* activateTasks(journal, (yield* create(journal)).state, serialDirection)
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(first), part(second, after)),
  } })
  return root.state
})

const openHandoff = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, pairedDirection)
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

const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined

test('currentCollectedFiles fails with InvalidEvidence when a later serial part modifies a line changed by an earlier part without declaring that line in changed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const earlier = { ...file('OLD\nKEPT\nTHIRD', 1), changed: [{ first: 1, last: 2 }] }
    const a = yield* finish(journal, initial, first, earlier, quote(2, 'KEPT'))
    const b = yield* finish(journal, a.state, second, file('NEW\nLOST\nTHIRD', 1), quote(1, 'NEW'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = currentCollectedFiles(reviewer, yield* historyAt(journal), collection)
    expect(whole).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    if (whole._tag === 'Failure') expect(whole.failure.why).toContain('Trace each changed line')
  })))))

test('a parent review reporting Breaks with an unsourced quote from a nested split traces line ownership to the leaf, returning the direct part then the leaf in one transaction', () =>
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

test('a parent review reporting Breaks with a sourced quote from an earlier serial part whose line was overwritten returns only the current line owner to Sent while leaving the earlier part Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [first])
    const a = yield* finish(journal, initial, first, file('OLD\nFACT', 1), quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, file('NEW\nFACT', 1), quote(1, 'NEW'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = Result.getOrThrow(currentCollectedFiles(reviewer, yield* historyAt(journal), collection))
    expect([...whole.values()][0]!.writers.values().next().value).toEqual([{ task: second, doneIn: b.event.number }])

    const cited = { ...quote(1, 'OLD'), source: { _tag: 'Part', task: first, doneIn: a.event.number } }
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(reviewer, cited, 'Breaks'))
    expect(returned.following).toMatchObject([
      { line: 'Task', key: second, from: 'Done', move: 'back', input: { _tag: 'Break' } },
    ])
    expect(returned.state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(returned.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    expect(returned.state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))

test('currentCollectedFiles fails with InvalidEvidence when two Independent parts change the same line differently', () =>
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
  })))))

test('submitting a parent review over two Independent parts that change the same line differently is refused with InvalidEvidence without appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [])
    const a = yield* finish(journal, initial, first, file('OLD\nFACT', 1), quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, file('NEW\nFACT', 1), quote(1, 'NEW'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const cited = { ...quote(1, 'NEW'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, rootFacts(reviewer, cited)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(reviewer)
  })))))

test('currentCollectedFiles takes a Deleted image from a later part over an earlier Present file', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [])
    const a = yield* finish(journal, initial, first, file('OLD\nKEPT', 1), quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, deleted('NEW\nKEPT', 2), quote(2, 'KEPT'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = Result.getOrThrow(currentCollectedFiles(reviewer, yield* historyAt(journal), collection))
    expect([...whole.values()][0]!.file).toMatchObject({ image: { _tag: 'Deleted', previousContents: 'OLD\nKEPT' } })
  })))))

test('currentCollectedFiles takes a Present image from a later part over an earlier Deleted file', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const initial = yield* openSerial(journal, [])
    const a = yield* finish(journal, initial, first, deleted('OLD\nKEPT', 1), quote(1, 'OLD'))
    const b = yield* finish(journal, a.state, second, file('NEW\nKEPT', 2), quote(2, 'KEPT'))
    const reviewer = yield* assigned(journal, b.state, taskKey)
    const collection = collectionOf(reviewer.tasks.get(taskKey)!.phase)!
    const whole = Result.getOrThrow(currentCollectedFiles(reviewer, yield* historyAt(journal), collection))
    expect([...whole.values()][0]!.file).toMatchObject({ image: { _tag: 'Present', contents: 'OLD\nKEPT' } })
  })))))

test('a parent review returning a Done subagent part while the worker session is Paused at full subagent capacity moves it to Sent with Review feedback without increasing usedSubagents', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const a = yield* finish(journal, opened.state, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
    const picked = yield* startChild(journal, a.state, second, opened.worker, 'Work')
    const b = yield* finish(journal, picked.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'), opened.worker)
    const unrelated = yield* send(journal, b.state.read, piece, maker)
    const busy = yield* startChild(journal, unrelated.state, piece, opened.worker, 'Work')
    const freedStaff = staffOfSession(busy.state, opened.worker)!
    expect(freedStaff.subagents._tag === 'Present' &&
      Number(subagentCapacity(busy.state, freedStaff).usedSubagents) === Number(freedStaff.subagents.count)).toBe(true)
    const paused = yield* observeSession(journal, busy.state, opened.worker.key, 'Paused')
    const review = yield* assigned(journal, paused.state, taskKey)
    const cited = { ...quote(1, 'B1'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const returned = yield* reviewed(journal, review, taskKey, rootFacts(review, cited, 'Breaks'))
    expect(returned.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    expect(Number(subagentCapacity(returned.state, staffOfSession(returned.state, opened.worker)!).usedSubagents)).toBe(1)
  })))))

const prepareRepairedSerial = (journal: Journal) => Effect.gen(function* () {
  const splitState = yield* openSerial(journal, [first])
  const doneFirst = yield* finish(journal, splitState, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
  const doneLater = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'))
  const firstReview = yield* assigned(journal, doneLater.state, taskKey)
  const returned = yield* reviewed(journal, firstReview, taskKey, rootFacts(
    firstReview, { ...quote(3, 'C1'), source: { _tag: 'Part', task: first, doneIn: doneFirst.event.number } }, 'Breaks'))
  return yield* finish(journal, returned.state, first, file('B1\nFACT\nC1repair', 3), quote(1, 'B1'))
})

test('applyEvent refuses a Reuse return on a reused later serial part with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const repeated = yield* prepareRepairedSerial(journal)
    const history = yield* historyAt(journal)
    expect(applyEvent(repeated.state, {
      ...taskLine(second), from: 'Done', move: 'back',
      input: { _tag: 'Reuse', repaired: first, doneIn: repeated.event.number },
      actor: { _tag: 'Human' }, number: EventNumber.make(repeated.state.read + 1),
      read: repeated.state.read, at: repeated.event.at,
    }, history)).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
  })))))

test('a parent review reporting Holds citing a reused later serial part’s superseded quote after an earlier repair is refused with InvalidEvidence without appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const repeated = yield* prepareRepairedSerial(journal)
    const collection = collectionOf(repeated.state.tasks.get(taskKey)!.phase)!
    const reviewer = yield* assigned(journal, repeated.state, taskKey)
    const evidence = { ...quote(3, 'C1'), source: { _tag: 'Part', ...collection.results[1]! } }
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(reviewer)
  })))))

const standard = TaskKey.make('task:cmd-standard')
const commandParent = TaskKey.make('task:cmd-parent')
const commandFirst = TaskKey.make('task:cmd-first')
const commandSecond = TaskKey.make('task:cmd-second')

const observedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const commandDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((value) => ({
    ...value, rules: [{ ...value.rules[0]! }, observedRule],
  })),
})
const commandOutcome = (stdout: string, exit = 0) => Schema.decodeUnknownSync(CommandOutcome)({
  _tag: exit === 0 ? 'Holds' : 'Breaks',
  criterion: observedRule,
  evidence: {
    source: { _tag: 'None' },
    observed: { _tag: 'CommandOutput', command: { _tag: 'Command', text: 'cat marker' }, exit, stdout, stderr: '' },
  },
})
const promptFacts = (project: Project, key: typeof TaskKey.Type, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: verdict, criterion, evidence })),
  findings: [],
})
const recordedOutcome = (project: Project, key: typeof TaskKey.Type) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected a recorded command outcome')
  return phase.outcomes[0]
}
const commandParentReview = (journal: Journal, parentStdout: string, parentExit = 0) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, commandDirection)
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(standard, [], 'Write')),
  } })).state
  state = (yield* staffInput(journal, {
    ...taskLine(standard), read: state.read, move: 'split', input: split(part(commandParent, [], 'Write')),
  })).state
  state = (yield* staffInput(journal, {
    ...taskLine(commandParent), read: state.read, move: 'split',
    input: split(part(commandFirst, [], 'Write'), part(commandSecond, [], 'Write')),
  })).state
  for (const partKey of [commandFirst, commandSecond] as const) {
    const working = (yield* begin(journal, state, partKey)).state
    const phase = working.tasks.get(partKey)?.phase
    if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
    const written = yield* report(journal, working, partKey, file('7', 1, `${partKey}.txt`), phase.attempt.number)
    const ready = yield* recordTaskCommands(journal, partKey, written.state.read, [commandOutcome('ok')])
    const reviewer = yield* assigned(journal, ready.state, partKey)
    const own = recordedOutcome(reviewer, partKey).evidence
    state = (yield* reviewed(journal, reviewer, partKey, promptFacts(reviewer, partKey, own))).state
  }
  const recorded = yield* recordTaskCommands(journal, commandParent, state.read, [commandOutcome(parentStdout, parentExit)])
  const reviewer = yield* assigned(journal, recorded.state, commandParent)
  return { state: reviewer, own: recordedOutcome(reviewer, commandParent).evidence }
})

test('a parent review reporting Holds citing its own command capture with source None moves the parent to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, '7')
    const done = yield* reviewed(journal, state, commandParent, promptFacts(state, commandParent, own))
    expect(done.state.tasks.get(commandParent)?.phase._tag).toBe('Done')
  })))))

test('a parent review whose own command capture fails with exit 1 raises NoRule with that capture while prompt criteria hold', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, 'bad', 1)
    const raised = yield* reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, quote(1, '7', `${commandFirst}.txt`)),
    )
    expect(raised.state.tasks.get(commandParent)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'NoRule', evidence: [own] },
    })
  })))))

test('a parent review reporting Breaks with an unsourced command capture is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, '7')
    const before = state.read
    const refused = yield* Effect.result(reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, own, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))

test('a parent review citing forged command output bytes is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, '7')
    const before = state.read
    const forged = { ...own, observed: { ...own.observed, stdout: 'forged' } }
    const refused = yield* Effect.result(reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, forged),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))

test('a parent review reporting Breaks citing a part’s wrong doneIn is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, 'ok')
    const before = state.read
    const wrongDone = { _tag: 'Part' as const, task: commandSecond, doneIn: state.tasks.get(commandFirst)!.changedIn }
    const refused = yield* Effect.result(reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, { ...own, source: wrongDone }, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))

test('a parent review reporting Breaks citing an older part command capture instead of the parent’s own capture is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* commandParentReview(journal, '7')
    const before = state.read
    const firstPhase = state.tasks.get(commandFirst)?.phase
    if (firstPhase?._tag !== 'Done' || !firstPhase.outcomes[0]) throw new Error('Expected the first part’s Done capture')
    const older = firstPhase.outcomes[0].evidence
    const source = { _tag: 'Part' as const, task: commandFirst, doneIn: state.tasks.get(commandFirst)!.changedIn }
    const refused = yield* Effect.result(reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, { ...older, source }, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))

test('a parent review reporting Breaks citing its own capture that repeats a part’s bytes with that part’s Done reference returns the parent to Split with the part in Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, 'ok')
    const source = { _tag: 'Part' as const, task: commandFirst, doneIn: state.tasks.get(commandFirst)!.changedIn }
    const returned = yield* reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, { ...own, source }, 'Breaks'),
    )
    expect(returned.state.tasks.get(commandParent)?.phase._tag).toBe('Split')
    expect(returned.state.tasks.get(commandFirst)?.phase._tag).toBe('Sent')
    expect(returned.state.tasks.get(commandSecond)?.phase._tag).toBe('Done')
  })))))

test('a parent review reporting Breaks attaching a part’s Done reference to bytes that part never observed is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, '7')
    const before = state.read
    const source = { _tag: 'Part' as const, task: commandSecond, doneIn: state.tasks.get(commandSecond)!.changedIn }
    const refused = yield* Effect.result(reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, { ...own, source }, 'Breaks'),
    ))
    expect(refused).toMatchObject({
      _tag: 'Failure', failure: { code: 'InvalidEvidence', why: expect.stringContaining('direct part') },
    })
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))

test('a parent review whose own failing capture is cited as Breaks with a part’s Done reference raises the parent NoRule while leaving its parts Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* commandParentReview(journal, 'bad', 1)
    const source = { _tag: 'Part' as const, task: commandFirst, doneIn: state.tasks.get(commandFirst)!.changedIn }
    const raised = yield* reviewed(
      journal, state, commandParent, promptFacts(state, commandParent, { ...own, source }, 'Breaks'),
    )
    expect(raised.state.tasks.get(commandParent)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'NoRule' },
    })
    expect(raised.state.tasks.get(commandFirst)?.phase._tag).toBe('Done')
    expect(raised.state.tasks.get(commandSecond)?.phase._tag).toBe('Done')
  })))))

const openWriteChain = (journal: Journal, value: Direction, keys: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, value)
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open', input: {
      ...draft, _tag: 'Partition', partition: split(part(keys[0]!, [], 'Write')),
    },
  })).state
  for (const [index, task] of keys.entries()) {
    const next = keys[index + 1]
    if (next) state = (yield* staffInput(journal, {
      ...taskLine(task), read: state.read, move: 'split', input: split(part(next, [], 'Write')),
    })).state
  }
  return { root: key, state }
})

test('a parent review with no command criterion refuses a Breaks outcome citing a part’s command capture with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const t2 = TaskKey.make('task:t2-command')
    const t3 = TaskKey.make('task:t3-command')
    const chain = yield* openWriteChain(journal, direction, [t2, t3])
    const working = (yield* begin(journal, chain.state, t3)).state
    const reported = (yield* staffInput(journal, {
      ...taskLine(t3), read: working.read, move: 'next', input: { attempt: 1, answer: 'Checked result', files: [] },
    })).state
    const rule = taskCommandRules(reported, reported.tasks.get(t3)!)[0]!
    const outcome = Schema.decodeUnknownSync(CommandOutcome)({
      _tag: 'Holds', criterion: rule,
      evidence: {
        source: { _tag: 'None' },
        observed: { _tag: 'CommandOutput', command: rule.verification, exit: 0, stdout: 'ok', stderr: '' },
      },
    })
    const queued = (yield* recordTaskCommands(journal, t3, reported.read, [outcome])).state
    const leafReviewer = yield* assigned(journal, queued, t3)
    const leafDone = (yield* reviewed(journal, leafReviewer, t3, { outcomes: [], findings: [] })).state
    if (leafDone.tasks.get(t3)?.phase._tag !== 'Done') throw new Error('Expected the deepest leaf to be Done')
    const named = { ...outcome.evidence, source: { _tag: 'Part' as const, task: t3, doneIn: leafDone.tasks.get(t3)!.changedIn } }
    const parent = leafDone.tasks.get(t2)!
    if (parent.phase._tag !== 'Reviewing') throw new Error('Expected the depth-2 parent to be Reviewing')
    if (taskCommandRules(leafDone, parent).length !== 0) throw new Error('Expected no command criterion on the depth-2 parent')
    const parentReviewer = yield* assigned(journal, leafDone, t2)
    const refused = yield* Effect.result(reviewed(journal, parentReviewer, t2, {
      outcomes: taskPromptCriteria(parentReviewer, parent).map((criterion) => ({
        _tag: 'Breaks' as const, criterion, evidence: named,
      })),
      findings: [],
    }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(parentReviewer.read)).toEqual([])
  })))))

const fixPiece = TaskKey.make('task:piece')
const fixProposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const fixWhy = Rationale.make('The review evidence identifies the cause.')
const pieceQuote = quote(1, '7', 'piece.txt')
const acceptedFixDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((entry) => ({
    ...entry,
    rules: entry.rules.map((rule) => ({ ...rule, brief: 'Use a clearer parent result.' })),
  })),
})

const assignedFixParent = (journal: Journal) => Effect.gen(function* () {
  const chain = yield* openWriteChain(journal, promptDirection, [fixPiece])
  const pieceDone = yield* finish(journal, chain.state, fixPiece, file('7\n8', 1, 'piece.txt'), pieceQuote)
  const parentReviewing = pieceDone.state.tasks.get(chain.root)
  if (parentReviewing?.phase._tag !== 'Reviewing') throw new Error('Expected the parent review')
  const state = yield* assigned(journal, pieceDone.state, chain.root)
  return { root: chain.root, state, pinned: parentReviewing.direction.value }
})

const findingRaisedParent = (journal: Journal) => Effect.gen(function* () {
  const { root, state, pinned } = yield* assignedFixParent(journal)
  const reported = yield* reviewed(journal, state, root, {
    outcomes: [{ _tag: 'Holds', criterion: { _tag: 'Direction', name: pinned.name, brief: pinned.brief }, evidence: pieceQuote }],
    findings: [{ text: Rationale.make('The direction does not cover this result.'), evidence: pieceQuote }],
  })
  return { root, state: reported.state }
})

const reviewedFixProposal = (journal: Journal) => Effect.gen(function* () {
  const { root, state } = yield* findingRaisedParent(journal)
  const assessed = (yield* staffInput(journal, {
    ...taskLine(root), read: state.read, move: 'assess', input: { missed: 'Guidance', why: fixWhy },
  })).state
  const submitted = (yield* cliProposal(journal, assessed, {
    ...fixProposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: root }, value: acceptedFixDirection },
  }, byPipeline)).state
  const draft = submitted.proposals.get(fixProposalLine.key)
  if (!draft) throw new Error('Expected the fix proposal')
  const assignedReview = (yield* assignProposalReview(journal, draft, session, submitted.read)).state
  const proposalReviewed = (yield* cliProposal(journal, assignedReview, {
    ...fixProposalLine, move: 'review',
    input: { facts: evidence('Holds', 'Direction'), risk: majorRisk('The change is Major.') },
  }, { _tag: 'Review', session, ...fixProposalLine, queuedIn: draft.changedIn })).state
  return { root, reviewed: proposalReviewed }
})

const acceptedFixProposal = (journal: Journal) => Effect.gen(function* () {
  const { root, reviewed: proposalReviewed } = yield* reviewedFixProposal(journal)
  const accepted = yield* ownerInput(journal, { ...fixProposalLine, read: proposalReviewed.read, move: 'accept', input: {} })
  return { root, reviewed: proposalReviewed, accepted }
})

test('a parent review reporting a finding raises NoRule retaining CollectedResults with Assess duty', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { root, state, pinned } = yield* assignedFixParent(journal)
    const reported = yield* reviewed(journal, state, root, {
      outcomes: [{ _tag: 'Holds', criterion: { _tag: 'Direction', name: pinned.name, brief: pinned.brief }, evidence: pieceQuote }],
      findings: [{ text: Rationale.make('The direction does not cover this result.'), evidence: pieceQuote }],
    })
    const raised = reported.state.tasks.get(root)
    expect(raised?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'NoRule' },
      retained: { _tag: 'Retained', result: { _tag: 'CollectedResults' } },
    })
    if (raised?.phase._tag !== 'Raised') throw new Error('Expected the parent finding raise')
    expect(fixDuty(reported.state, raised)).toBe('Assess')
  })))))

test('assessing a finding-raised parent for Guidance moves its fixDuty to DraftFix', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { root, state } = yield* findingRaisedParent(journal)
    const assessed = (yield* staffInput(journal, {
      ...taskLine(root), read: state.read, move: 'assess', input: { missed: 'Guidance', why: fixWhy },
    })).state
    expect(fixDuty(assessed, assessed.tasks.get(root)!)).toBe('DraftFix')
  })))))

test('accepting a parent guidance fix proposal reopens its Done part for Recheck while returning the parent to Split', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { root, reviewed: proposalReviewed } = yield* reviewedFixProposal(journal)
    const accepted = yield* ownerInput(journal, { ...fixProposalLine, read: proposalReviewed.read, move: 'accept', input: {} })
    expect(accepted.following.map(({ line: eventLine, from, move }) => [eventLine, from, move])).toEqual([
      ['Task', 'Raised', 'applyFix'], ['Task', 'Done', 'back'], ['Task', 'ReadyToReview', 'next'],
      ['Task', 'ReadyToReview', 'recheck'],
    ])
    expect(accepted.state.tasks.get(root)?.phase._tag).toBe('Split')
    expect(accepted.state.tasks.get(root)?.direction.value).toEqual(acceptedFixDirection)
    expect(accepted.state.tasks.get(fixPiece)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
  })))))

test('folding a parent guidance fix without reopening its Done part fails with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { reviewed: proposalReviewed, accepted } = yield* acceptedFixProposal(journal)
    const truncated = fold([accepted.event, accepted.following[0]!], proposalReviewed, journalGuidance(journal).snapshot())
    expect(truncated).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
  })))))

test('completing a Recheck review on a reopened part moves the part to Done collecting the fixed parent into Reviewing', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { root, accepted } = yield* acceptedFixProposal(journal)
    const pieceReviewer = yield* assigned(journal, accepted.state, fixPiece)
    const pieceRechecked = yield* reviewed(journal, pieceReviewer, fixPiece, quoted(pieceReviewer, fixPiece, pieceQuote))
    expect(pieceRechecked.state.tasks.get(fixPiece)?.phase._tag).toBe('Done')
    expect(pieceRechecked.state.tasks.get(root)?.phase._tag).toBe('Reviewing')
  })))))

test('a breaking review on a fixed parent returns the parent to Split with the cited leaf in Sent carrying the fixed direction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { root, accepted } = yield* acceptedFixProposal(journal)
    const fixed = accepted.state.tasks.get(root)!.direction
    const pieceReviewer = yield* assigned(journal, accepted.state, fixPiece)
    const pieceRechecked = yield* reviewed(journal, pieceReviewer, fixPiece, quoted(pieceReviewer, fixPiece, pieceQuote))
    const parentReviewer = yield* assigned(journal, pieceRechecked.state, root)
    const criterion = fixed.value
    const returned = yield* reviewed(journal, parentReviewer, root, {
      outcomes: [{
        _tag: 'Breaks', criterion: { _tag: 'Direction', name: criterion.name, brief: criterion.brief },
        evidence: pieceQuote,
      }],
      findings: [],
    })
    expect(returned.state.tasks.get(root)?.phase._tag).toBe('Split')
    const resumed = returned.state.tasks.get(fixPiece)
    expect(resumed?.phase).toMatchObject({
      _tag: 'Sent',
      feedback: {
        _tag: 'Review',
        breaks: [{ _tag: 'Breaks', criterion: { _tag: 'Direction', name: criterion.name, brief: criterion.brief } }],
      },
    })
    expect(resumed?.direction).toEqual(fixed)
    expect(Number(resumed?.retryCount)).toBe(0)
    const replay = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
    expect(replay).toEqual(returned.state)
  })))))

const direct = TaskKey.make('task:direct')
const handoff = TaskKey.make('task:handoff')
const branchPiece = TaskKey.make('task:branch-piece')

const unevenDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Work directly', role: host.key },
    { name: 'Hand off the work', role: host.key },
  ]),
})

const unevenPart = (
  task: typeof TaskKey.Type,
  order:
    | { readonly _tag: 'Independent' }
    | { readonly _tag: 'Serial'; readonly after: readonly typeof TaskKey.Type[]; readonly needs: 'Result' | 'Finished' } = {
      _tag: 'Independent',
    },
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  reviewer: 'role:pipeline', labels: [], artifact: { _tag: 'None' as const }, stage: 'Work directly', order,
  why: 'This part fits one attempt.',
})

const unevenSplit = (...parts: ReturnType<typeof unevenPart>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})

const reportFiles = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, files: readonly string[],
  attempt: number, changed = 1, contents = '7\n8',
) => staffInput(journal, {
  ...taskLine(key), read: project.read, move: 'next',
  input: {
    attempt, answer: 'Checked result',
    files: files.map((path) => ({ path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }] })),
  },
})

const simpleQuote = (path: string) => quote(1, '7', path)

const unevenFacts = (project: Project, key: typeof TaskKey.Type, path: string, verdict: 'Holds' | 'Breaks') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: verdict, criterion, evidence: simpleQuote(path) })),
  findings: [],
})

const unevenEvidenceFor = (tier: 'Direction' | 'Standard' | 'Rule', path: string) => {
  const standard = unevenDirection.standards[0]!
  const holds = { _tag: 'Holds' as const, evidence: simpleQuote(path) }
  switch (tier) {
    case 'Rule': return { ...holds, criterion: standard.rules[0]! }
    case 'Standard': return { ...holds, criterion: standard }
    case 'Direction': return { ...holds, criterion: { _tag: 'Direction' as const, name: unevenDirection.name, brief: unevenDirection.brief } }
  }
}

const openUnevenBranches = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, unevenDirection)
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: unevenSplit(unevenPart(direct), unevenPart(handoff, { _tag: 'Serial', after: [direct], needs: 'Finished' })),
    },
  })
  const branch = yield* staffInput(journal, {
    ...taskLine(handoff), read: root.state.read, move: 'split', input: unevenSplit(unevenPart(branchPiece)),
  })
  return branch.state
})

const openFreeUnevenPair = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, unevenDirection)
  const { key, ...draft } = draftFor(active)
  return (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: { ...draft, _tag: 'Partition', partition: unevenSplit(unevenPart(direct), unevenPart(handoff)) },
  })).state
})

const openOrderedUnevenPair = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, unevenDirection)
  const { key, ...draft } = draftFor(active)
  return (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: unevenSplit(unevenPart(direct), unevenPart(handoff, { _tag: 'Serial', after: [direct], needs: 'Finished' })),
    },
  })).state
})

const finishUnevenPart = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, files: readonly string[],
  attempt = 1, changed = 1, contents = '7\n8',
) => Effect.gen(function* () {
  const working = (yield* begin(journal, project, key)).state
  const reported = (yield* reportFiles(journal, working, key, files, attempt, changed, contents)).state
  const queued = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const reviewer = yield* assigned(journal, queued, key)
  return yield* reviewed(journal, reviewer, key, unevenFacts(reviewer, key, files[0]!, 'Holds'))
})

const prepareUnevenCollection = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* openUnevenBranches(journal)
  const directDone = yield* finishUnevenPart(journal, opened, direct, ['direct.txt', 'shared.txt'])
  const first = yield* finishUnevenPart(journal, directDone.state, branchPiece, ['piece.txt', 'shared.txt'])
  const firstReview = first.state.tasks.get(handoff)?.phase
  if (firstReview?._tag !== 'Reviewing' || firstReview.result._tag !== 'CollectedResults')
    throw new Error('Expected collected review')
  const original = firstReview.result
  const originalReference = original.results[0]!
  const history = yield* historyAt(journal)
  const originalInputs = Result.getOrThrow(collectedReview(first.state, history, original))
  return {
    state: first.state,
    directDone: first.state.tasks.get(direct)!,
    first,
    original,
    originalReference,
    originalInputs,
    reportPosition: originalInputs[0]!.completion.result.reportedIn,
  }
})

const prepareRepairedBranch = (journal: Journal) => Effect.gen(function* () {
  const prepared = yield* prepareUnevenCollection(journal)
  const handoffReviewer = yield* assigned(journal, prepared.state, handoff)
  const breaks = unevenFacts(handoffReviewer, handoff, 'piece.txt', 'Breaks')
  const returned = yield* reviewed(journal, handoffReviewer, handoff, {
    ...breaks,
    outcomes: breaks.outcomes.map((outcome) => ({
      ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part' as const, ...prepared.originalReference } },
    })),
  })
  const repaired = yield* finishUnevenPart(
    journal, returned.state, branchPiece, ['piece.txt', 'shared.txt'], 2, 1, '7\nrepaired',
  )
  const newCollection = repaired.following[0]
  if (newCollection?.line !== 'Task' || newCollection.from !== 'Split' || newCollection.move !== 'next')
    throw new Error('Expected a new collection event')
  const repairedReference = newCollection.input.results[0]!
  const handoffReady = yield* assigned(journal, repaired.state, handoff)
  const segment = yield* reviewed(journal, handoffReady, handoff, unevenFacts(handoffReady, handoff, 'piece.txt', 'Holds'))
  const rootReviewer = yield* assigned(journal, segment.state, taskKey)
  return { ...prepared, returned, repaired, repairedReference, rootReviewer }
})

const dropInput = (project: Project, key: typeof TaskKey.Type) => ({
  ...taskLine(key), read: project.read, move: 'drop' as const,
  input: {
    why: 'The sender has withdrawn this work.',
    found: { _tag: 'NotStarted' as const, evidence: [artifactQuote] },
  },
})

test('taskReviewCriteria assigns Direction, Standard, and Rule tiers across an uneven partition tree', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* openUnevenBranches(journal)
    expect(taskReviewCriteria(state, state.tasks.get(taskKey)!).map(({ _tag }) => _tag)).toEqual(['Direction'])
    expect(taskReviewCriteria(state, state.tasks.get(direct)!).map(({ _tag }) => _tag)).toEqual(['Standard', 'Rule'])
    expect(taskReviewCriteria(state, state.tasks.get(handoff)!).map(({ _tag }) => _tag)).toEqual(['Standard'])
    expect(taskReviewCriteria(state, state.tasks.get(branchPiece)!).map(({ _tag }) => _tag)).toEqual(['Rule'])
  })))))

test('a direct part review omitting its Standard criterion is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openUnevenBranches(journal)
    const working = (yield* begin(journal, opened, direct)).state
    const reported = (yield* reportFiles(journal, working, direct, ['direct.txt'], 1)).state
    const queued = (yield* recordTaskCommands(journal, direct, reported.read, [])).state
    const reviewer = yield* assigned(journal, queued, direct)
    const rule = unevenDirection.standards[0]!.rules[0]!
    expect(yield* Effect.result(reviewed(journal, reviewer, direct, {
      outcomes: [{ _tag: 'Holds', criterion: rule, evidence: simpleQuote('direct.txt') }], findings: [],
    }))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))))

test('CollectedResults stores part references without embedding file contents', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { first, original, originalReference } = yield* prepareUnevenCollection(journal)
    expect(originalReference).toEqual({ task: branchPiece, doneIn: first.event.number })
    expect(original).not.toHaveProperty('files')
  })))))

test('PartResult rejects an excess reportedIn property', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { originalReference, reportPosition } = yield* prepareUnevenCollection(journal)
    expect(Schema.decodeUnknownResult(PartResult, { onExcessProperty: 'error' })({
      ...originalReference, reportedIn: reportPosition,
    })).toMatchObject({ _tag: 'Failure' })
  })))))

test('resolveResult returns undefined for a mismatched task key', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, originalReference } = yield* prepareUnevenCollection(journal)
    expect(resolveResult(state, yield* historyAt(journal), { ...originalReference, task: direct })).toBeUndefined()
  })))))

test('resolveResult returns undefined for a report position instead of a Done position', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, originalReference, reportPosition } = yield* prepareUnevenCollection(journal)
    expect(resolveResult(state, yield* historyAt(journal), { ...originalReference, doneIn: reportPosition })).toBeUndefined()
  })))))

test('parentOf returns the enclosing branch parent for a nested part', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* prepareUnevenCollection(journal)
    expect(parentOf(state, branchPiece)?.key).toBe(handoff)
  })))))

test('taskMembership reports Current for an active nested part', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* prepareUnevenCollection(journal)
    expect(taskMembership(state, state.tasks.get(branchPiece)!)).toBe('Current')
  })))))

test('recordObserved refuses a Reuse return on a Done part referencing an unrelated sibling with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, directDone } = yield* prepareUnevenCollection(journal)
    expect(yield* Effect.result(recordObserved(journal, { _tag: 'Human' }, state.read, {
      ...taskLine(branchPiece), from: 'Done', move: 'back',
      input: { _tag: 'Reuse', repaired: direct, doneIn: directDone.changedIn },
    }))).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
  })))))

test('a parent review citing a file from a sibling outside its partition is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* prepareUnevenCollection(journal)
    const reviewer = yield* assigned(journal, state, handoff)
    expect(yield* Effect.result(reviewed(journal, reviewer, handoff, unevenFacts(reviewer, handoff, 'direct.txt', 'Breaks'))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
  })))))

test('projectTaskWords includes reported and Done positions for a returned parent’s prior collection', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareUnevenCollection(journal)
    const reviewer = yield* assigned(journal, prepared.state, handoff)
    const breaks = unevenFacts(reviewer, handoff, 'piece.txt', 'Breaks')
    const returned = yield* reviewed(journal, reviewer, handoff, {
      ...breaks,
      outcomes: breaks.outcomes.map((outcome) => ({
        ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part' as const, ...prepared.originalReference } },
      })),
    })
    const words = projectTaskWords(returned.state, returned.state.tasks.get(handoff)!, null, yield* historyAt(journal))
    expect(words).toContain(`reported at ${prepared.reportPosition}, Done at ${prepared.originalReference.doneIn}`)
  })))))

test('collectedReview preserves the original inputs after a cited return and subsequent part repair', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { repaired, original, originalInputs } = yield* prepareRepairedBranch(journal)
    expect(Result.getOrThrow(collectedReview(repaired.state, yield* historyAt(journal), original))).toEqual(originalInputs)
  })))))

test('resolveResult returns the repaired file contents for the newer collection reference', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { repaired, repairedReference } = yield* prepareRepairedBranch(journal)
    expect(resolveResult(repaired.state, yield* historyAt(journal), repairedReference)?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: '7\nrepaired' } }, { image: { contents: '7\nrepaired' } }],
    })
  })))))

test('a parent review reporting Holds with an unsourced quote on a file written by multiple parts is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { rootReviewer } = yield* prepareRepairedBranch(journal)
    const samePath = unevenFacts(rootReviewer, taskKey, 'shared.txt', 'Holds')
    expect(yield* Effect.result(reviewed(journal, rootReviewer, taskKey, samePath)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(rootReviewer.read)).toEqual([])
  })))))

test('a parent review reporting Holds citing a superseded part reference after repair is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { rootReviewer, originalReference } = yield* prepareRepairedBranch(journal)
    const samePath = unevenFacts(rootReviewer, taskKey, 'shared.txt', 'Holds')
    const oldSource = {
      ...samePath,
      outcomes: samePath.outcomes.map((outcome) => ({
        ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part' as const, ...originalReference } },
      })),
    }
    expect(yield* Effect.result(reviewed(journal, rootReviewer, taskKey, oldSource)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(rootReviewer.read)).toEqual([])
  })))))

test('a parent review reporting Holds pinned to the current repaired part reference moves the parent to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { rootReviewer, repairedReference, directDone } = yield* prepareRepairedBranch(journal)
    const samePath = unevenFacts(rootReviewer, taskKey, 'shared.txt', 'Holds')
    const pinned = {
      ...samePath,
      outcomes: samePath.outcomes.map((outcome) => ({
        ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part' as const, ...repairedReference } },
      })),
    }
    const done = yield* reviewed(journal, rootReviewer, taskKey, pinned)
    expect(done.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', outcomes: pinned.outcomes })
    expect(done.state.tasks.get(direct)).toEqual(directDone)
    expect(done.state.tasks.get(handoff)?.phase._tag).toBe('Done')
    expect(done.state.tasks.get(branchPiece)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
  })))))

test('a completed part projection does not embed a history property', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { rootReviewer } = yield* prepareRepairedBranch(journal)
    expect(rootReviewer.tasks.get(branchPiece)).not.toHaveProperty('history')
  })))))

const prepareDirectTierReview = (journal: Journal, tier: 'Direction' | 'Standard') => Effect.gen(function* () {
  const whole = tier === 'Direction'
  const key = whole ? taskKey : direct
  const sent = whole
    ? (yield* send(journal, (yield* activateTasks(journal, (yield* create(journal)).state, unevenDirection)).read)).state
    : yield* openUnevenBranches(journal)
  const working = (yield* begin(journal, sent, key)).state
  const reported = (yield* reportFiles(journal, working, key, ['direct.txt'], 1)).state
  const queued = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const ready = yield* assigned(journal, queued, key)
  return {
    key,
    sent,
    ready,
    higher: unevenEvidenceFor(tier, 'direct.txt'),
    rule: unevenEvidenceFor('Rule', 'direct.txt'),
  }
})

for (const tier of ['Direction', 'Standard'] as const) {
  test(`direct work review omitting its Rule criterion is refused with InvalidEvidence — ${tier}`, () =>
    withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const { key, sent, ready, higher } = yield* prepareDirectTierReview(journal, tier)
      expect(taskReviewCriteria(sent, sent.tasks.get(key)!).map(({ _tag }) => _tag)).toEqual([tier, 'Rule'])
      expect(yield* Effect.result(reviewed(journal, ready, key, { outcomes: [higher], findings: [] })))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
      expect(yield* journal.eventsAfter(ready.read)).toEqual([])
    })))))

  test(`direct work review reporting a breaking Rule returns the task to Working with Review feedback — ${tier}`, () =>
    withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const { key, ready, higher, rule } = yield* prepareDirectTierReview(journal, tier)
      const breakingRule = { ...rule, _tag: 'Breaks' as const }
      const returned = yield* reviewed(journal, ready, key, { outcomes: [higher, breakingRule], findings: [] })
      expect(returned.state.tasks.get(key)?.phase).toMatchObject({
        _tag: 'Working', attempt: { feedback: { _tag: 'Review', breaks: [breakingRule] } },
      })
    })))))

  test(`direct work review holding both its tier and its Rule moves the task to Done — ${tier}`, () =>
    withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const { key, ready, higher, rule } = yield* prepareDirectTierReview(journal, tier)
      const breakingRule = { ...rule, _tag: 'Breaks' as const }
      const returned = yield* reviewed(journal, ready, key, { outcomes: [higher, breakingRule], findings: [] })
      const repaired = (yield* reportFiles(journal, returned.state, key, ['direct.txt'], 1)).state
      const queued = (yield* recordTaskCommands(journal, key, repaired.read, [])).state
      const retry = yield* assigned(journal, queued, key)
      const completed = yield* reviewed(journal, retry, key, { outcomes: [higher, rule], findings: [] })
      expect(completed.state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Done', outcomes: [higher, rule] })
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(completed.state)
    })))))
}

test('an unplaceable collected edit is refused instead of being dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openFreeUnevenPair(journal)
    const firstDone = yield* finishUnevenPart(journal, opened, direct, ['shared.txt'], 1, 1, '7\n8')
    const longer = yield* finishUnevenPart(journal, firstDone.state, handoff, ['shared.txt'], 1, 4, '7\n8\n9\n10')
    expect(longer.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', result: { _tag: 'CollectedResults' } })
    const reviewer = yield* assigned(journal, longer.state, taskKey)
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, unevenFacts(reviewer, taskKey, 'shared.txt', 'Holds')))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    if (refused._tag !== 'Failure') throw new Error('Expected the unplaceable edit to be refused')
    expect(refused.failure.why).toContain('Place every changed line')
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(reviewer)
  })))))

test('sender can drop a parent with only dropped parts', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openOrderedUnevenPair(journal)
    const firstDropped = (yield* staffInput(journal, dropInput(opened, direct))).state
    const secondDropped = (yield* staffInput(journal, dropInput(firstDropped, handoff))).state
    const dropped = yield* ownerInput(journal, dropInput(secondDropped, taskKey))
    expect(dropped.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
  })))))

test('confirming a Review stop on a Requested parent review moves the parent to Dropped with no following events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openOrderedUnevenPair(journal)
    const firstDone = yield* finishUnevenPart(journal, opened, direct, ['first.txt'])
    const mixed = (yield* staffInput(journal, dropInput(firstDone.state, handoff))).state
    const assignment = yield* assigned(journal, mixed, taskKey)
    const actor = reviewAs(assignment, taskLine(taskKey))
    const request = yield* ownerInput(journal, dropInput(assignment, taskKey))
    const closed = yield* submit(journal, {
      ...taskLine(taskKey), read: request.state.read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: actor.queuedIn, found: { _tag: 'Finished', evidence: [artifactQuote] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    expect(closed.following).toEqual([])
    expect(closed.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
    expect(Result.getOrThrow(fold([closed.event, ...closed.following], request.state, journalGuidance(journal).snapshot()))).toEqual(closed.state)
  })))))

test('shared-checkout interference is presented to the task sender', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openOrderedUnevenPair(journal)
    const working = (yield* begin(journal, opened, direct)).state
    const raised = yield* staffInput(journal, {
      ...taskLine(direct), read: working.read, move: 'raise',
      input: { attempt: 1, reason: 'Interference', evidence: [simpleQuote('shared.txt')] },
    })
    expect(raised.state.tasks.get(direct)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'Interference' } })
    const { step } = yield* waitOnProject(journal, Effect.succeed(session.key), working.read)
    expect(step).toMatchObject({ for: 'Interference', subject: { task: { key: direct } } })
  })))))

test('a drop request over a stale parent collection is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openOrderedUnevenPair(journal)
    const firstDone = yield* finishUnevenPart(journal, opened, direct, ['left.txt'])
    const secondDone = yield* finishUnevenPart(journal, firstDone.state, handoff, ['right.txt'])
    const parentReview = yield* assigned(journal, secondDone.state, taskKey)
    const target = parentReview.tasks.get(direct)!
    const stalePhase = target.work._tag === 'Parent'
      ? { _tag: 'Split' as const, feedback: { _tag: 'None' as const }, lastAttempt: { _tag: 'None' as const } }
      : { _tag: 'Sent' as const, feedback: { _tag: 'None' as const }, previous: { _tag: 'None' as const },
        lastAttempt: { _tag: 'None' as const } }
    const stale: Project = {
      ...parentReview,
      tasks: new Map(parentReview.tasks).set(direct, {
        ...target, phase: stalePhase, changedIn: EventNumber.make(Number(parentReview.read)),
      } as Task),
    }
    const event = Schema.decodeUnknownSync(StoredEvent)({
      line: 'Task', key: taskKey, from: 'Reviewing', move: 'drop', actor: { _tag: 'Human' },
      number: EventNumber.make(Number(parentReview.read) + 1), read: parentReview.read,
      at: new Date().toISOString(),
      input: { why: 'The collection changed.', found: { _tag: 'None' } },
    })
    expect(applyEvent(stale, event, noHistory)).toMatchObject({
      _tag: 'Failure', failure: { code: 'WrongMove' },
    })
  })))))

const liveStandard = TaskKey.make('task:live-cmd-standard')
const liveParent = TaskKey.make('task:live-cmd-parent')
const liveFirst = TaskKey.make('task:live-cmd-first')
const liveSecond = TaskKey.make('task:live-cmd-second')

const doneRecordedOutcome = (project: Project, key: typeof TaskKey.Type) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Done' || !phase.outcomes[0]) throw new Error('Expected a recorded outcome in Done')
  return phase.outcomes[0]
}

const workLiveCommandPart = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, marker: string, fileless = false,
) => Effect.gen(function* () {
  const working = project.tasks.get(key)?.phase._tag === 'Working' ? project : (yield* begin(journal, project, key)).state
  const phase = working.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, 'marker'), marker)
  if (fileless) {
    yield* staffInput(journal, {
      ...taskLine(key), read: working.read, move: 'next',
      input: { attempt: Number(phase.attempt.number), answer: 'Observed the artifact' },
    })
  } else {
    writeFileSync(join(directory, `${key}.txt`), '7')
    yield* report(journal, working, key, file('7', 1, `${key}.txt`), Number(phase.attempt.number))
  }
  const observed = (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
  const own = recordedOutcome(observed, key).evidence
  const reviewer = yield* assigned(journal, observed, key)
  return (yield* reviewed(journal, reviewer, key, promptFacts(reviewer, key, own))).state
})

const prepareLiveCommandParent = (
  journal: Journal, firstMarker: string, secondMarker: string, parentMarker: string, fileless = false,
) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, commandDirection)
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: { ...draft, _tag: 'Partition', partition: split(part(liveStandard, [], 'Write')) },
  })).state
  state = (yield* staffInput(journal, {
    ...taskLine(liveStandard), read: state.read, move: 'split', input: split(part(liveParent, [], 'Write')),
  })).state
  state = (yield* staffInput(journal, {
    ...taskLine(liveParent), read: state.read, move: 'split',
    input: split(part(liveFirst, [], 'Write'), part(liveSecond, [], 'Write')),
  })).state
  state = yield* workLiveCommandPart(journal, state, liveFirst, firstMarker, fileless)
  state = yield* workLiveCommandPart(journal, state, liveSecond, secondMarker, fileless)
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, 'marker'), parentMarker)
  const observed = (yield* runTaskCommands(journal, liveParent, liveTaskCommands(directory))).state
  const reviewer = yield* assigned(journal, observed, liveParent)
  return {
    state: reviewer,
    own: recordedOutcome(reviewer, liveParent).evidence,
    firstSeen: doneRecordedOutcome(reviewer, liveFirst).evidence,
    secondSeen: doneRecordedOutcome(reviewer, liveSecond).evidence,
  }
})

const inventedCommandEvidence = {
  source: { _tag: 'None' as const },
  observed: {
    _tag: 'CommandOutput' as const, command: observedRule.verification, exit: 0, stdout: '9', stderr: '',
  },
}

test('a parent review reporting Breaks citing an invented command output is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* prepareLiveCommandParent(journal, '3', '5', '5')
    const refused = yield* Effect.result(reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, inventedCommandEvidence, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a parent review reporting Breaks citing a sibling’s command capture under another part’s Done reference is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, firstSeen } = yield* prepareLiveCommandParent(journal, '3', '5', '5')
    const source = { _tag: 'Part' as const, task: liveSecond, doneIn: state.tasks.get(liveSecond)!.changedIn }
    const refused = yield* Effect.result(reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, { ...firstSeen, source }, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a parent review reporting Breaks citing forged command bytes under a part’s Done reference is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* prepareLiveCommandParent(journal, '3', '5', '3')
    const source = { _tag: 'Part' as const, task: liveFirst, doneIn: state.tasks.get(liveFirst)!.changedIn }
    const forged = { ...own, source, observed: { ...own.observed, stdout: '9' } }
    const refused = yield* Effect.result(reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, forged, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a parent review reporting Breaks citing its own live command observation with the matching part’s Done reference emits Done.back for that part only', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* prepareLiveCommandParent(journal, '3', '5', '5')
    const source = { _tag: 'Part' as const, task: liveSecond, doneIn: state.tasks.get(liveSecond)!.changedIn }
    const returned = yield* reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, { ...own, source }, 'Breaks'),
    )
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[liveSecond, 'Done', 'back']])
    expect(returned.state.tasks.get(liveFirst)?.phase._tag).toBe('Done')
    expect(returned.state.tasks.get(liveSecond)?.phase._tag).not.toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot())))
      .toEqual(returned.state)
  })))), 30_000)

test('a parent review reporting Breaks with an unsourced shared command output equal to both parts’ captures is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own, firstSeen, secondSeen } = yield* prepareLiveCommandParent(journal, '3', '3', '3')
    expect(firstSeen).toEqual(own)
    expect(secondSeen).toEqual(own)
    const refused = yield* Effect.result(reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, own, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a parent review reporting Breaks naming one part behind a shared command output emits Done.back for that part only', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* prepareLiveCommandParent(journal, '3', '3', '3')
    const source = { _tag: 'Part' as const, task: liveFirst, doneIn: state.tasks.get(liveFirst)!.changedIn }
    const returned = yield* reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, { ...own, source }, 'Breaks'),
    )
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[liveFirst, 'Done', 'back']])
    expect(returned.state.tasks.get(liveSecond)?.phase._tag).toBe('Done')
  })))), 30_000)

test('a parent review of fileless parts reporting Breaks citing an invented command output is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* prepareLiveCommandParent(journal, '3', '5', '3', true)
    const refused = yield* Effect.result(reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, inventedCommandEvidence, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a parent review of fileless parts reporting Breaks citing a sibling’s command capture under the named part’s Done reference is refused with InvalidEvidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, secondSeen } = yield* prepareLiveCommandParent(journal, '3', '5', '3', true)
    const source = { _tag: 'Part' as const, task: liveFirst, doneIn: state.tasks.get(liveFirst)!.changedIn }
    const refused = yield* Effect.result(reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, { ...secondSeen, source }, 'Breaks'),
    ))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))), 30_000)

test('a parent review of fileless parts reporting Breaks citing its own command observation with the matching part’s Done reference emits Done.back for that part only', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, own } = yield* prepareLiveCommandParent(journal, '3', '5', '3', true)
    const source = { _tag: 'Part' as const, task: liveFirst, doneIn: state.tasks.get(liveFirst)!.changedIn }
    const returned = yield* reviewed(
      journal, state, liveParent, promptFacts(state, liveParent, { ...own, source }, 'Breaks'),
    )
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[liveFirst, 'Done', 'back']])
  })))), 30_000)
