import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, open, ownerInput, pipeline, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, taskKey } from '../../../../src/store/task.probe.ts'
import { Direction, ReadPosition, TaskKey, type Project } from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { taskChildren } from '../task-tree.ts'
import { integer, readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const check = 'splitDependency'
const origin = ReadPosition.make(0)
const rootLine = { line: 'Task', key: taskKey } as const
const stageNames = ['Plan the change', 'Make the change', 'Check the result'] as const
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, [
      ...stageNames.map((name) => ({ name, role: direction.stages[0]!.role })),
      { name: 'Pipeline stage', role: pipeline.key },
    ]),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  stage: 'Plan the change', reviewer: 'role:pipeline', order: { _tag: 'Independent' as const },
  why: 'This work fits the assigned staff model.',
  labels: [], artifact: { _tag: 'None' as const },
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const firstSplit = (journal: Journal, project: Project, partition: ReturnType<typeof plan>, read = project.read) => {
  const { key, ...draft } = draftFor(project)
  return ownerInput(journal, { read, ...rootLine, key, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })
}

for (const kind of ['success', 'fault', 'mutant'] as const) test('split dependency witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* projectFor(journal)
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    let revision = 0
    let blocked = false
    for (const step of trace.states.slice(1)) {
      if (step.action !== 'split') continue
      const prior = project
      const pickedBasis = integer(picked(step.picks.basis))
      const chosen = picked(step.picks.chosen)
      if (!Array.isArray(chosen)) throw new Error('The witness must pick a partition')
      const keys = chosen.map((key) => String(key).toLowerCase())
      const duplicate = new Set(keys).size !== keys.length
      const stale = pickedBasis !== revision
      const read = stale ? ReadPosition.make(project.read + 1) : project.read
      const partition = plan(...keys.map((key) => part('revision-' + revision + '-' + key)))
      const result = yield* Effect.result(revision === 0
        ? firstSplit(journal, project, partition, read)
        : ownerInput(journal, { ...rootLine, read, move: 'split', input: partition }))
      if (Result.isFailure(result)) {
        expect(result.failure.code).toBe(stale ? 'Stale' : 'InvalidInput')
        expect(yield* journal.eventsAfter(prior.read)).toEqual([])
        // The mutant accepts a duplicated part; the engine refuses it, so the
        // replay records the disagreement and stops.
        if (kind === 'mutant' && !stale && duplicate) blocked = true
      } else {
        expect({ stale, duplicate }).toEqual({ stale: false, duplicate: false })
        expect(JSON.stringify(result.success.following.map(({ input }) => input)))
          .toBe(JSON.stringify(partition.parts.map((draft) => ({ _tag: 'Part', ...draft }))))
        project = result.success.state
        revision += 1
      }
      expectConsistent(project)
      const events = yield* projectEvents(journal, readPosition(page.current()))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(project)
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(project)
      if (blocked) break
      expect(revision).toBe(integer(step.state.read))
      const parent = project.tasks.get(taskKey)
      if (!parent) continue
      const parts = taskChildren(project, parent)
      expect(parts.map(({ phase }) => phase._tag)).toEqual(keys.map(() => 'Sent'))
      expect(parts.every((task) => task.direction.number === parent.direction.number)).toBe(true)
      expect(parts.every((task) => !('stages' in task) && !('attachments' in task))).toBe(true)
    }
    expect(blocked).toBe(kind === 'mutant')
  })))))
