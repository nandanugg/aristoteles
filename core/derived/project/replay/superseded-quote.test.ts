import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, ReadPosition, TaskKey, taskReviewCriteria,
  type Project, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { applyEvent, fold, historyOf } from '../../../state/project.ts'
import { resolveResult, reusable } from '../../../state/parent-review.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey } from '../../../../src/store/task.probe.ts'

const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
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

// The first part lands, the later part lands on the first result, then a review returns the first.
const prepare = (journal: Journal, splitState: Project) => Effect.gen(function* () {
  const doneFirst = yield* finish(journal, splitState, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
  const firstReference = { task: first, doneIn: doneFirst.event.number }
  const doneLater = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'))
  const laterReference = { task: second, doneIn: doneLater.event.number }
  const reviewer = yield* assigned(journal, doneLater.state, taskKey)
  const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(
    reviewer, { ...quote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
  return { state: returned.state, following: returned.following, firstReference, laterReference }
})

const repairFirst = (journal: Journal, state: Project) =>
  finish(journal, state, first, file('B1\nFACT\nC1repair', 3), quote(1, 'B1'))

const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined
const laterPhase = (state: Project, key: typeof TaskKey.Type) => state.tasks.get(key)?.phase

test('a superseded serial quote cannot close the parent after an earlier repair', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, [first])
    const prepared = yield* prepare(journal, splitState)
    expect(prepared.following).toMatchObject([{ ...taskLine(first), from: 'Done', move: 'back' }])

    const repeated = yield* repairFirst(journal, prepared.state)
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

    // The reused result's old line 3 is no longer the current whole. Its historical quote
    // cannot support a holds claim, and the review appends nothing.
    const reviewer = yield* assigned(journal, repeated.state, taskKey)
    const evidence = { ...quote(3, 'C1'), source: { _tag: 'Part', ...collection.results[1]! } }
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(reviewer)
  })))))
