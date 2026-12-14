// The questionFollowsTask witness: a replaced or dropped task drops its open question in
// the same append, and a later answer is refused. The mutant leaves the question open.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, artifactQuote, draftFor } from '../../../../src/store/task.probe.ts'
import { Direction, QuestionKey, TaskKey, taskMembership, type Project, type StoredEvent } from '../../../schema/project.ts'
import { readPosition } from '../../../state/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'

const check = 'questionFollowsTask'
const kinds = ['success', 'fault', 'mutant'] as const
const stageNames = ['Plan the change', 'Make the change', 'Check the result'] as const
const firstKey = TaskKey.make('task:first')

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stageNames.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})

const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage: 'Plan the change', order: { _tag: 'Independent' } as const,
  why: 'This work fits the assigned staff model.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff fits one review.', parts,
})

const nameOf = (event: StoredEvent): string | undefined => {
  if (event.line === 'Task' && (event.move === 'split' || event.move === 'joinParts' || event.move === 'redistribute'))
    return 'Replace'
  if (event.line === 'Task' && (event.move === 'drop' || event.move === 'close')) return 'DropTask'
  if (event.line === 'Question' && event.move === 'drop') return 'DropQuestion'
  if (event.line === 'Question' && event.move === 'answer') return 'Answer'
  return undefined
}

type Shot = { task: string, question: string, journal: string[], refused: boolean }

const snapshot = (state: Readonly<Record<string, unknown>>): Shot => ({
  task: state.task as string,
  question: state.question as string,
  journal: (state.journal as readonly string[]).slice(),
  refused: state.refused === true,
})

const claimed = (project: Project) => {
  const task = project.tasks.get(firstKey)
  if (!task) throw new Error('Missing the first part')
  return task
}

for (const kind of kinds) test('question follows its task witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const project = yield* projectFor(journal)
    const { key, ...draft } = draftFor(project)
    const split = yield* ownerInput(journal, {
      read: project.read, line: 'Task', key, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan(part('first'), part('second')) },
    })
    const subject = { line: 'Question', owner: { _tag: 'Task', key: firstKey }, key: QuestionKey.make('question:scope') } as const
    const asked = yield* staffInput(journal, { ...subject, read: split.state.read, move: 'open',
      input: { to: { _tag: 'Human' }, text: 'Where does this scope belong?', expects: { _tag: 'ShortAnswer' } } })
    let current = asked.state
    const baseline = readPosition(current)
    let refused = false
    const answer = () => ownerInput(journal, { ...subject, read: current.read, move: 'answer',
      input: { answer: { _tag: 'ShortAnswer', text: 'Answered.' } } })
    const observe = () => Effect.promise(async (): Promise<Shot> => {
      const events = await Effect.runPromise(journal.eventsAfter(baseline))
      const task = claimed(current)
      const phase = task.phase
      return {
        task: taskMembership(current, task) === 'Replaced' ? 'Replaced'
          : phase._tag === 'Dropped' ? 'TaskDropped' : phase._tag,
        question: current.tasks.get(firstKey)?.questions.get(subject.key)?.state._tag ?? 'Missing',
        journal: events.flatMap((event) => nameOf(event) ?? []),
        refused,
      }
    })
    expect(yield* observe()).toEqual(snapshot(trace.states[0]!.state))
    for (const step of trace.states.slice(1)) {
      const expected = snapshot(step.state)
      switch (step.action) {
        case '': break
        case 'replace': {
          current = (yield* ownerInput(journal, { line: 'Task', key, read: current.read, move: 'split',
            input: plan(part('revised-first'), part('second')) })).state
          break
        }
        case 'dropTask': {
          current = (yield* staffInput(journal, { line: 'Task', key: firstKey, read: current.read, move: 'drop',
            input: { why: 'The sender retires this part.',
              found: { _tag: 'NotStarted', evidence: [artifactQuote] } } })).state
          break
        }
        case 'answer': {
          current = (yield* answer()).state
          break
        }
        case 'lateAnswer': {
          const outcome = yield* Effect.result(answer())
          expect(Result.getOrThrow(Result.flip(outcome)).code).toBe('WrongMove')
          refused = true
          break
        }
        default: throw new Error('Unknown question action: ' + step.action)
      }
      const actual = yield* observe()
      // The mutant changes the question state without its explicit drop event; the
      // engine appends the event in the same append as the task move.
      if (kind === 'mutant' && !expected.journal.includes('DropQuestion') &&
          actual.journal.includes('DropQuestion')) {
        expect(actual.question).toBe('Dropped')
        expect(actual.journal.filter((name) => name !== 'DropQuestion')).toEqual(expected.journal)
        expect(actual.journal.at(-1)).toBe('DropQuestion')
        return
      }
      expect(actual).toEqual(expected)
    }
  }))),
))
