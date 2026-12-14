import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  CommandOutcome, Direction, ReadPosition, TaskKey, taskReviewCriteria,
  type Project, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, historyOf } from '../../../state/project.ts'
import { currentCollectedFiles } from '../../../state/parent-review.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, toWorking, taskKey } from '../../../../src/store/task.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'

const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const first = TaskKey.make('task:t4-first')
const second = TaskKey.make('task:t4-second')
const piece = TaskKey.make('task:t4-piece')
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
    ...draft, _tag: 'Partition', partition: split(part(first), part(second, after)),
  } })
  return root.state
})

const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined

test('finding 8: a partial serial overlap is refused instead of dropping the earlier part’s other line', () =>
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

    const evidence = { ...quote(1, 'NEW'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey, rootFacts(reviewer, evidence)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
  })))))

test('finding 9: an unsourced nested citation returns the direct part and then its own part', () =>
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

test('finding 10: a sourced superseded quote returns the current line owner', () =>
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
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[second, 'Done', 'back']])
    expect(returned.state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(returned.state.tasks.get(second)?.phase._tag).toBe('Sent')
    expect(returned.state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))

test('B12: a prompt outcome accepts captured command output', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const promptRule = promptDirection.standards[0]!.rules[0]!
    const commandRule = direction.standards[0]!.rules[0]!
    const withBoth = Schema.decodeUnknownSync(Direction)({
      ...direction, standards: [{
        ...direction.standards[0], rules: [commandRule, promptRule],
      }],
    })
    const working = (yield* toWorking(journal, withBoth)).state
    const workingPhase = working.tasks.get(taskKey)?.phase
    if (workingPhase?._tag !== 'Working') throw new Error('Expected the leaf to be working')
    const written = yield* report(journal, working, taskKey, file('7', 1, 'output'), workingPhase.attempt.number)
    // The task’s Rule set includes a command, so the captured outcome is available to the review.
    const outcome = Schema.decodeUnknownSync(CommandOutcome)({
      _tag: 'Holds', criterion: commandRule,
      evidence: { source: { _tag: 'None' }, observed: {
        _tag: 'CommandOutput', command: { _tag: 'Command', text: 'bun test' }, exit: 0, stdout: 'ok', stderr: '',
      } },
    })
    const ready = (yield* recordTaskCommands(journal, taskKey, written.state.read, [outcome])).state
    const reviewer = yield* assigned(journal, ready, taskKey)
    const directionValue = ready.tasks.get(taskKey)!.direction.value
    const facts = {
      outcomes: [
        { _tag: 'Holds', criterion: { _tag: 'Direction', name: directionValue.name, brief: directionValue.brief },
          evidence: { ...quote(1, '7', 'output') } },
        { _tag: 'Holds', criterion: promptRule, evidence: outcome.evidence },
      ],
      findings: [],
    }
    const done = yield* reviewed(journal, reviewer, taskKey, facts)
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
  })))))
