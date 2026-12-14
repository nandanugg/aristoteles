import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectReportCommand } from '../../../../adapters/cli/commands/project.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal, pipeline } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, send, taskKey } from '../../../../src/store/task.probe.ts'
import { Authority } from '../../../actions/project.ts'
import { Direction, QuestionKey, ReadPosition, TaskKey, parentOf, taskMembership, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { nextStep, questionsFor } from '../next-step.ts'
import { taskChildren } from '../task-tree.ts'
import { integer, readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const check = 'splitDependency'
const origin = ReadPosition.make(0)
const rootLine = { line: 'Task', key: taskKey } as const
const staffAuthority = Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session } as const) })
const stageNames = ['Plan the change', 'Make the change', 'Check the result', 'Record the work', 'Hand it over'] as const
const projectFor = (journal: Journal, stageCount = 3) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, [
      ...stageNames.slice(0, stageCount).map((name) => ({ name, role: direction.stages[0]!.role })),
      { name: 'Pipeline stage', role: pipeline.key },
    ]),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})
const part = (key: string, after: readonly typeof TaskKey.Type[] = []) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  stage: 'Plan the change', reviewer: 'role:pipeline', order: after.length
    ? { _tag: 'Serial' as const, after: after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This work fits the assigned staff model.',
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
const beginPart = (journal: Journal, project: Project, key: typeof TaskKey.Type, read = project.read) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read, input: {} })

for (const kind of ['success', 'fault', 'mutant'] as const) test('a meaning-based partition names distinct parts at the current read — ' + kind, () =>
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

test('the assignee raises before working and only the sender repairs or retires a part', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const sent = yield* send(journal, project.read)
    const report = { reason: 'TooBig', why: 'The brief spans separate changes.' }
    const raised = yield* projectReportCommand(journal, taskKey, sent.state.read, Bun.YAML.stringify(report)).pipe(staffAuthority)
    expect(raised.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Brief', why: report.why }, retained: { _tag: 'NoResult' },
    })
    const first = part('first'), third = part('third')
    const second = part('second', [first.task])
    const request = { ...rootLine, read: raised.state.read, move: 'split', input: plan(first, second, third) }
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(staffInput(journal, request)))).code).toBe('WrongActor')
    const split = yield* ownerInput(journal, request)
    const raisedChild = yield* projectReportCommand(journal, first.task, split.state.read, Bun.YAML.stringify(report)).pipe(staffAuthority)
    const droppedInput = { line: 'Task', key: first.task, read: raisedChild.state.read, move: 'drop', input: { why: 'The sender will replace this part.' } }
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(ownerInput(journal, droppedInput)))).code).toBe('WrongActor')
    const dropped = yield* staffInput(journal, droppedInput)
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(beginPart(journal, dropped.state, second.task)))).code).toBe('WrongMove')
    const replacement = part('second-without-first')
    const changed = yield* ownerInput(journal, { ...rootLine, read: dropped.state.read, move: 'split',
      input: plan(replacement, third),
    })
    expect(changed.state.tasks.get(first.task)?.phase._tag).toBe('Dropped')
    expect(taskMembership(changed.state, changed.state.tasks.get(first.task)!)).toBe('Replaced')
    expect(parentOf(changed.state, first.task)?.key).toBe(taskKey)
    expect(changed.state.tasks.get(first.task)).not.toHaveProperty('parent')
    expect(taskMembership(changed.state, changed.state.tasks.get(second.task)!)).toBe('Replaced')
    expect((yield* beginPart(journal, changed.state, replacement.task)).state.tasks.get(replacement.task)?.phase._tag).toBe('Working')
  })))))

test('the partition transaction rolls back on child append failure and refuses a fifth level', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal, 5)
    const initial = plan(part('left'), part('right'))
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec(`CREATE TRIGGER fail_child BEFORE INSERT ON project_event WHEN NEW.number = ${project.read + 2}
        BEGIN SELECT RAISE(ABORT, 'interrupted split test'); END`)
      expect(Result.getOrThrow(Result.flip(yield* Effect.result(firstSplit(journal, project, initial)))).code).toBe('Unavailable')
      expect(yield* journal.eventsAfter(project.read)).toEqual([])
      db.exec('DROP TRIGGER fail_child')
    } finally { db.close() }
    project = (yield* firstSplit(journal, project, initial)).state
    const nested = (parent: string, from: number) => staffInput(journal, {
      line: 'Task', key: 'task:' + parent, read: project.read, move: 'split',
      input: plan(part('left-' + from), part('right-' + from)),
    })
    project = (yield* nested('left', 3)).state
    project = (yield* nested('left-3', 2)).state
    const refused = yield* Effect.result(nested('left-2', 1))
    expect(Result.getOrThrow(Result.flip(refused)).why).toContain('at most four levels')
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
  })))))

test('join and redistribute preserve an unchanged child and reject a live replacement', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal, 4)
    const right = part('right')
    const initial = plan(part('one'), part('two'), right)
    project = (yield* firstSplit(journal, project, initial)).state
    const joined = plan(part('left'), right)
    const revise = (move: 'joinParts' | 'redistribute' | 'split', partition: ReturnType<typeof plan>, read = project.read) =>
      ownerInput(journal, { ...rootLine, read, move, input: partition })
    const firstRead = project.read
    const beforeJoin = project.tasks.get(right.task)
    const result = yield* revise('joinParts', joined)
    expect(result.following).toHaveLength(1)
    project = result.state
    expect(project.tasks.get(right.task)).toEqual(beforeJoin)
    const newBoundary = plan(part('three'), part('four'))
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(revise('redistribute', newBoundary, firstRead)))).code).toBe('Stale')
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(revise('redistribute',
      plan(part('three'), part('four'), part('five')))))).code).toBe('InvalidInput')
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(revise('joinParts', newBoundary)))).code).toBe('InvalidInput')
    project = (yield* revise('redistribute', newBoundary)).state
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(revise('redistribute', newBoundary)))).code).toBe('InvalidInput')
    project = (yield* beginPart(journal, project, newBoundary.parts[0]!.task)).state
    const replaceBusy = yield* Effect.result(revise('split', plan(part('new-left'), part('new-right'))))
    expect(Result.getOrThrow(Result.flip(replaceBusy)).why).toContain('Keep active and completed parts')
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
  })))))

test('a replaced part drops its open question in the same append, and a new part asks again', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const first = part('first')
    const second = part('second')
    const split = yield* firstSplit(journal, project, plan(first, second))
    const subject = { line: 'Question', owner: { _tag: 'Task', key: first.task }, key: QuestionKey.make('question:scope') } as const
    const input = { to: { _tag: 'Human' }, text: 'Where does this scope belong?', expects: { _tag: 'ShortAnswer' } }
    const asked = yield* staffInput(journal, { ...subject, read: split.state.read, move: 'open', input })
    const revised = yield* ownerInput(journal, { ...rootLine, read: asked.state.read, move: 'split',
      input: plan(part('revised-first'), second),
    })
    const { state } = revised
    // The replacement drops the question in its own append, before the new part opens.
    expect(revised.following).toMatchObject([
      { ...subject, from: 'Open', move: 'drop', number: revised.event.number + 1 },
      { line: 'Task', key: 'task:revised-first', from: null, move: 'open', number: revised.event.number + 2 },
    ])
    expect(state.tasks.get(first.task)?.questions.get(subject.key)?.state).toMatchObject({
      _tag: 'Dropped', why: 'The sender replaced the task that owns this question.',
    })
    // The page and work wait read questionsFor, so neither lists the dropped question.
    expect(questionsFor(state, state.owner)).toEqual([])
    expect(nextStep(state, state.owner, yield* journal.eventsAfter(origin))).toEqual({ _tag: 'Awaiting' })
    expect(yield* Effect.result(ownerInput(journal, {
      ...subject, read: state.read, move: 'answer', input: { answer: { _tag: 'ShortAnswer', text: 'Use the revised first part.' } },
    }))).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    // The dropped question stays in the journal and in the replaced task's history.
    const history = yield* journal.eventsAfter(origin)
    expect(history.filter(({ line, move }) => line === 'Question' && move === 'drop')).toHaveLength(1)
    expect(Result.getOrThrow(fold(history, null, journalGuidance(journal).snapshot()))).toEqual(state)
    // The new part needs the answer, so the sender asks again on that part.
    const again = yield* staffInput(journal, {
      line: 'Question', owner: { _tag: 'Task', key: 'task:revised-first' }, key: 'question:again',
      read: state.read, move: 'open', input,
    })
    expect(questionsFor(again.state, state.owner)).toMatchObject([{
      owner: { _tag: 'Task', key: 'task:revised-first' }, question: { key: 'question:again' },
    }])
  })))))

test('a dropped task drops its open question in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal)
    const first = part('first')
    const second = part('second')
    const split = yield* firstSplit(journal, project, plan(first, second))
    const subject = { line: 'Question', owner: { _tag: 'Task', key: second.task }, key: QuestionKey.make('question:second') } as const
    const input = { to: { _tag: 'Human' }, text: 'What belongs to the second part?', expects: { _tag: 'ShortAnswer' } }
    const asked = yield* staffInput(journal, { ...subject, read: split.state.read, move: 'open', input })
    const why = 'The sender retires this part.'
    const dropped = yield* staffInput(journal, {
      line: 'Task', key: second.task, read: asked.state.read, move: 'drop', input: { why },
    })
    expect(dropped.state.tasks.get(second.task)?.phase).toMatchObject({ _tag: 'Dropped', why })
    expect(dropped.following).toMatchObject([
      { ...subject, from: 'Open', move: 'drop', number: dropped.event.number + 1, input: { why } },
    ])
    expect(dropped.state.tasks.get(second.task)?.questions.get(subject.key)?.state).toMatchObject({ _tag: 'Dropped', why })
    expect(questionsFor(dropped.state, dropped.state.owner)).toEqual([])
    expect(questionsFor(dropped.state, session)).toEqual([])
    expect(yield* Effect.result(ownerInput(journal, {
      ...subject, read: dropped.state.read, move: 'answer', input: { answer: { _tag: 'ShortAnswer', text: 'Too late.' } },
    }))).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    const history = yield* journal.eventsAfter(origin)
    expect(history.slice(-2).map(({ line, move }) => [line, move])).toEqual([['Task', 'drop'], ['Question', 'drop']])
    expect(Result.getOrThrow(fold(history, null, journalGuidance(journal).snapshot()))).toEqual(dropped.state)
  })))))


test('a meaning-based partition opens parts by role without a stage range', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal, 3)
    const first = { ...part('meaning-first'), stage: 'Pipeline stage' }
    const second = part('meaning-second')
    const opened = yield* firstSplit(journal, project, plan(first, second))
    const parent = opened.state.tasks.get(taskKey)!
    if (parent.work._tag !== 'Parent') throw new Error('Expected a split parent')
    const taskRoleKey = (project: Project, key: Of<typeof TaskKey>) => {
      const task = project.tasks.get(key)!
      return task.direction.value.stages.find(({ name }) => name === task.stage)!.role
    }
    expect(parent.work.partition.parts.map(({ task }) => [task, taskRoleKey(opened.state, task)]))
      .toEqual([[first.task, pipeline.key], [second.task, host.key]])
    const [child, sibling] = taskChildren(opened.state, parent)
    expect(child?.direction).toEqual(parent.direction)
    expect(child?.labels).toEqual(parent.labels)
    expect(child ? taskRoleKey(opened.state, child.key) : undefined).toBe(pipeline.key)
    expect(child).not.toHaveProperty('stages')
    expect(child).not.toHaveProperty('attachments')
    expect(child).not.toHaveProperty('omitted')
    expect(sibling ? taskRoleKey(opened.state, sibling.key) : undefined).toBe(host.key)
    // The whole direction guides both parts; no part role needs to match a stage role.
    expect(child?.direction.value.stages).toEqual(parent.direction.value.stages)
    const working = (yield* beginPart(journal, opened.state, first.task)).state
    expect(working.tasks.get(first.task)?.phase._tag).toBe('Working')
  })))))

test('a partition cannot change an existing child’s own fields', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    const one = part('one')
    const two = part('two')
    project = (yield* firstSplit(journal, project, plan(one, two))).state
    const changed = { ...one, summary: { lead: 'A different goal.', points: ['A different goal.'] }, brief: 'A different goal.' }
    const reordered = { ...two, order: { _tag: 'Serial' as const, after: [one.task], needs: 'Result' as const } }
    const refused = yield* Effect.result(ownerInput(journal, { ...rootLine, read: project.read,
      move: 'redistribute', input: plan(changed, reordered) }))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('InvalidInput')
    expect(String(project.tasks.get(one.task)?.brief)).toBe('Complete the part.')
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
  })))))
