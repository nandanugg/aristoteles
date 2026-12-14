import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { Direction, QuestionKey, TaskKey } from '../../../schema/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { questionsFor } from '../next-step.ts'

// The Codex Brief-1 question probe, inverted: a dropped part accepts no new question.
const stageNames = ['Plan the change', 'Make the change', 'Check the result'] as const
const firstKey = TaskKey.make('task:first')

const projectFor = (journal: Parameters<typeof create>[0]) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stageNames.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})

const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage: stageNames[0]!, order: { _tag: 'Independent' } as const,
  why: 'This work fits the assigned staff model.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff fits one review.', parts,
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
    expect(questionsFor(dropped.state, dropped.state.owner).map(({ question }) => question.key)).not.toContain(subject.key)
    expect(dropped.state.tasks.get(firstKey)?.questions.get(subject.key)).toBeUndefined()
    expect(yield* journal.eventsAfter(dropped.state.read)).toEqual([])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))
