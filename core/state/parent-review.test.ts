import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  Direction, ReadPosition, TaskKey, taskReviewCriteria,
  type Project, type Task,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { currentCollectedFiles } from './parent-review.ts'
import { fold, historyOf } from './project.ts'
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
