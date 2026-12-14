// B9: one retirement rule for questions. A dropped task accepts no new question, and dropping a
// parent drops a Done child's open question in the same append.
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  QuestionKey, ReadPosition, TaskKey, taskReviewCriteria, type Project,
} from '../../../schema/project.ts'
import { fold } from '../../../state/project.ts'
import type { Journal } from '../../../services/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs } from '../../../../src/store/task.probe.ts'
import { questionsFor } from '../next-step.ts'

const firstKey = TaskKey.make('task:first')

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, promptDirection))).state
})

const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage: 'Write', order: { _tag: 'Independent' } as const,
  why: 'This work fits the assigned staff model.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff fits one review.', parts,
})

const evidence = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file: 'output', lines: { first: 1, last: 1 }, text: '7' } }
const result = { path: 'output', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }

const heldFacts = (project: Project, key: typeof TaskKey.Type) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds' as const, criterion, evidence }
      : { _tag: 'Holds' as const, criterion, evidence }),
  findings: [],
})

// Work a leaf part to Done through its report, commands and review.
const finish = (journal: Journal, project: Project, key: typeof TaskKey.Type) => Effect.gen(function* () {
  const working = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  const phase = working.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = (yield* staffInput(journal, { line: 'Task', key, read: working.read, move: 'next', input: {
    attempt: phase.attempt.number, answer: 'Checked result', files: [result],
  } })).state
  const ready = (yield* recordTaskCommands(journal, key, written.read, [])).state
  const reviewer = (yield* startChild(journal, ready, key, session, 'Review')).state
  return (yield* submit(journal, { line: 'Task', key, read: reviewer.read, move: 'review',
    input: { facts: heldFacts(reviewer, key) } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer, { line: 'Task', key })) }))).state
})

test('B9: a dropped part accepts no new question', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const { key, ...draft } = draftFor(project)
    const split = yield* ownerInput(journal, { read: project.read, line: 'Task', key, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan(part('first'), part('second')) } })
    const dropped = yield* staffInput(journal, { line: 'Task', key: firstKey, read: split.state.read, move: 'drop',
      input: { why: 'The sender retires this part.' } })
    const subject = { line: 'Question', owner: { _tag: 'Task', key: firstKey }, key: QuestionKey.make('question:after-drop') } as const
    const asked = yield* Effect.result(staffInput(journal, { ...subject, read: dropped.state.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'Where does this scope belong?', expects: { _tag: 'ShortAnswer' } } }))
    expect(asked).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect(yield* journal.eventsAfter(dropped.state.read)).toEqual([])
    expect(dropped.state.tasks.get(firstKey)?.questions.size).toBe(0)
  })))))

test('B9: dropping a waiting parent drops a Done child\'s open question in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const { key, ...draft } = draftFor(project)
    const split = yield* ownerInput(journal, { read: project.read, line: 'Task', key, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan(part('first')) } })
    const done = yield* finish(journal, split.state, firstKey)
    expect(done.tasks.get(firstKey)?.phase._tag).toBe('Done')
    expect(done.tasks.get(key)?.phase._tag).toBe('Reviewing')
    const subject = { line: 'Question', owner: { _tag: 'Task', key: firstKey }, key: QuestionKey.make('question:child') } as const
    const asked = yield* staffInput(journal, { ...subject, read: done.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'Should the parent finish?', expects: { _tag: 'ShortAnswer' } } })
    expect(questionsFor(asked.state, asked.state.owner)).toHaveLength(1)
    const why = 'The finished part is sufficient and the parent can be retired.'
    const dropped = yield* ownerInput(journal, { line: 'Task', key, read: asked.state.read, move: 'drop',
      input: { why } })
    expect(dropped.state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Dropped', why })
    expect(dropped.following).toMatchObject([
      { ...subject, from: 'Open', move: 'drop', input: { why } },
    ])
    expect(dropped.state.tasks.get(firstKey)?.questions.get(subject.key)?.state).toMatchObject({ _tag: 'Dropped', why })
    expect(questionsFor(dropped.state, dropped.state.owner)).toEqual([])
    expect(questionsFor(dropped.state, session)).toEqual([])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))
