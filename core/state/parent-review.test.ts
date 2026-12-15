import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  CommandOutcome, Direction, EventNumber, ReadPosition, TaskKey, taskPromptCriteria, taskReviewCriteria,
  type Project, type Task,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { currentCollectedFiles } from './parent-review.ts'
import { applyEvent, fold, historyOf } from './project.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey } from '../../src/store/task.probe.ts'

const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const piece = TaskKey.make('task:nested-piece')
const shared = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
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
  const active = yield* activateTasks(journal, (yield* create(journal)).state, serialDirection)
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(first), part(second, after)),
  } })
  return root.state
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
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[second, 'Done', 'back']])
    expect(returned.state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(returned.state.tasks.get(second)?.phase._tag).toBe('Sent')
    expect(returned.state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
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
