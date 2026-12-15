import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, resultInput, reviewAs } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { Direction, PartOrder, TaskKey, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'partOrder'
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})
const part = (key: string, order: Of<typeof PartOrder> = { _tag: 'Independent' }) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const openParent = (journal: Journal, project: Project, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project)
  return (yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })
const dropPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, read: project.read, move: 'drop', input: { why: 'The sender retired this part.' } })
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const working = project.tasks.get(key)?.phase._tag === 'Sent'
    ? (yield* beginPart(journal, project, key)).state : project
  const reported = yield* staffInput(journal, { ...resultInput(working.read), key })
  const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
  const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
  const line = { line: 'Task', key } as const
  return (yield* submit(journal, { ...line, read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line)) }))).state
})
const refused = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const result = yield* Effect.result(beginPart(journal, project, key))
  expect(Result.getOrThrow(Result.flip(result)).code).toBe('WrongMove')
})

for (const kind of ['success', 'fault', 'mutant'] as const) test(`${check} witness — ${kind}`, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* projectFor(journal)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    let opened = false
    let blocked = false
    for (const step of trace.states.slice(1)) {
      if (step.action === '') continue
      if (!opened) {
        const need = String(step.state.need)
        if (need !== 'Finished' && need !== 'Result') throw new Error('The witness must choose a need')
        project = yield* openParent(journal, project, plan(
          part('first'), part('second', { _tag: 'Serial', after: [first], needs: need }),
        ))
        opened = true
      }
      switch (step.action) {
        case 'choose': break
        case 'finish': project = yield* finishPart(journal, project, first); break
        case 'dropPart': project = (yield* dropPart(journal, project, first)).state; break
        case 'start': {
          const result = yield* Effect.result(beginPart(journal, project, second))
          if (Result.isFailure(result)) {
            // The mutant starts a Result part after a Dropped predecessor; the
            // engine refuses, so the replay records the disagreement and stops.
            expect(kind).toBe('mutant')
            blocked = true
          } else project = result.success.state
          break
        }
        case 'refuse': yield* refused(journal, project, second); break
        default: throw new Error('Unexpected part-order witness action: ' + step.action)
      }
      if (blocked) break
      expectConsistent(project)
    }
    if (kind === 'success') {
      expect(blocked).toBe(false)
      expect(project.tasks.get(second)?.phase._tag).toBe('Working')
    }
    if (kind === 'mutant') expect(blocked).toBe(true)
  })))))
