import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectReportCommand } from '../../../../adapters/cli/commands/project.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { create, host, open, ownerInput, pipeline, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, resultInput, reviewAs, send, taskKey } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { Direction, QuestionKey, ReadPosition, TaskKey, parentOf, taskMembership, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { nextStep, questionsFor } from '../next-step.ts'
import { taskChildren } from '../task-tree.ts'
import { integer, readTrace } from './driver.ts'
import { picked } from './itf.probe.ts'

const check = 'splitDependency'
const origin = ReadPosition.make(0)
const rootLine = { line: 'Task', key: taskKey } as const
const staffAuthority = Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session } as const) })
const stageNames = ['Plan the change', 'Make the change', 'Check the result', 'Record the work', 'Hand it over'] as const
const projectFor = (journal: Journal, stageCount = 3) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], stages: stageNames.slice(0, stageCount).map((name) => ({ ...direction.stages[0], name })),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})
const part = (key: string, dependsOn: readonly typeof TaskKey.Type[] = []) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, goal: 'Complete the part.',
  role: host.key, dependency: { _tag: 'Serial', dependsOn }, why: 'This work fits the assigned staff model.',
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
const finishPart = (journal: Journal, working: Project, key: typeof TaskKey.Type) => Effect.gen(function* () {
  const reported = yield* staffInput(journal, { ...resultInput(working.read), key })
  const ready = yield* submitNothingToReview(journal, reported.state, key)
  const line = { line: 'Task', key } as const
  const assigned = yield* startChild(journal, ready, key, session, 'Review')
  return (yield* submit(journal, { ...line, read: assigned.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
})
const submitNothingToReview = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  Effect.map(recordTaskCommands(journal, key, project.read, []), ({ state }) => state)

for (const kind of ['success', 'fault', 'mutant'] as const) test('ordered partition and serial admission — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* projectFor(journal)
    const initialRead = project.read
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    let revision = 0
    let blocked = false
    for (const step of trace.states.slice(1)) {
      const prior = project
      switch (step.action) {
        case '': break
        case 'open':
        case 'split': {
          const parts = [part('revision-' + revision + '-0'), part('revision-' + revision + '-1')]
          const pickedRead = integer(picked(step.picks.read))
          const read = pickedRead === revision ? project.read
            : pickedRead === 0 ? initialRead : ReadPosition.make(project.read + 1)
          const partition = plan(...parts)
          const result = yield* Effect.result(step.action === 'open' ? firstSplit(journal, project, partition, read)
            : ownerInput(journal, { ...rootLine, read, move: 'split', input: partition }))
          const wanted = integer(step.state.basis)
          if (Result.isFailure(result)) {
            expect(result.failure.code).toBe(pickedRead === revision ? 'InvalidInput' : 'Stale')
            expect(yield* journal.eventsAfter(prior.read)).toEqual([])
          } else {
            expect(result.success.following.map(({ input }) => input)).toEqual([{ _tag: 'Part' }, { _tag: 'Part' }])
            project = result.success.state
            if (kind === 'mutant' && step.state.refusedMeaning === true) {
              // The mutant demands a stage spine. The engine accepts the meaning-based
              // partition, so the replay records the disagreement and stops.
              blocked = true
            } else {
              expect(wanted).toBe(revision + 1)
              expect(result.success.event.move).toBe(revision === 0 ? 'open' : 'split')
              revision = wanted
            }
          }
          break
        }
        case 'startFirst':
        case 'startSecond':
        case 'finishFirst': {
          const parent = project.tasks.get(taskKey)!
          const [first, second] = taskChildren(project, parent)
          if (!first || !second) throw new Error('The split must have two parts')
          if (step.action === 'startFirst') {
            const refused = yield* Effect.result(beginPart(journal, project, second.key))
            expect(Result.getOrThrow(Result.flip(refused)).code).toBe('WrongMove')
            project = (yield* beginPart(journal, project, first.key)).state
          } else if (step.action === 'finishFirst') {
            project = yield* finishPart(journal, project, first.key)
          } else project = (yield* beginPart(journal, project, second.key)).state
          break
        }
        default: throw new Error('Unexpected split witness action: ' + step.action)
      }
      const events = yield* projectEvents(journal, readPosition(page.current()))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(project)
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin)))).toEqual(project)
      if (blocked) break
      expect(revision).toBe(integer(step.state.basis))
      const parent = project.tasks.get(taskKey)
      if (!parent) continue
      const parts = taskChildren(project, parent)
      expect<unknown>(parts.map(({ phase }) => phase._tag)).toEqual([step.state.first, step.state.second])
      expect(parts.every((task) => task.direction.acceptedIn === parent.direction.acceptedIn)).toBe(true)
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
      _tag: 'Raised', reason: 'TooBig', origin: { _tag: 'Brief', why: report.why }, retained: { _tag: 'NoResult' },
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
    const db = new Database(path)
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
    expect(Result.getOrThrow(fold(history))).toEqual(state)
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
    expect(Result.getOrThrow(fold(history))).toEqual(dropped.state)
  })))))


test('a meaning-based partition opens parts by role without a stage range', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* projectFor(journal, 3)
    const first = { ...part('meaning-first'), role: pipeline.key }
    const second = part('meaning-second')
    const opened = yield* firstSplit(journal, project, plan(first, second))
    const parent = opened.state.tasks.get(taskKey)!
    if (parent.work._tag !== 'Parent') throw new Error('Expected a split parent')
    expect(parent.work.partition.parts.map(({ task, role }) => [task, role]))
      .toEqual([[first.task, pipeline.key], [second.task, host.key]])
    const [child, sibling] = taskChildren(opened.state, parent)
    expect(child?.direction).toEqual(parent.direction)
    expect(child?.facts).toEqual(parent.facts)
    expect(child?.role).toBe(pipeline.key)
    expect(child).not.toHaveProperty('stages')
    expect(child).not.toHaveProperty('attachments')
    expect(child).not.toHaveProperty('omitted')
    expect(sibling?.role).toBe(host.key)
    // The whole direction guides both parts; no part role needs to match a stage role.
    expect(child?.direction.value.stages).toEqual(parent.direction.value.stages)
    const working = (yield* beginPart(journal, opened.state, first.task)).state
    expect(working.tasks.get(first.task)?.phase._tag).toBe('Working')
  })))))
