import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectReportCommand } from '../../adapters/cli/commands/project.ts'
import { Authority } from '../actions/project.ts'
import { readOpenProject } from '../actions/staff-session.ts'
import { taskChildren } from '../derived/project/task-tree.ts'
import {
  Brief, ConcurrencyLimit, Direction, Label, Name, PartDraft, Rationale, RoleKey, Summary, TaskKey, TokenCount,
  Words, parentOf, taskMembership, type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { create, host, open, ownerInput, pipeline, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, send, taskKey, toWorking } from '../../src/store/task.probe.ts'

const parent = TaskKey.make('task:tree')

const partOf = (task: string, after: readonly string[], stage: Of<typeof PartDraft>['stage']): Of<typeof PartDraft> => ({
  task: TaskKey.make(task),
  name: Name.make('Part ' + task.replace('task:', '')),
  summary: Summary.make({ lead: Words.make('Do the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do the part.'),
  stage,
  reviewer: RoleKey.make('role:pipeline'),
  order: (after.length
    ? { _tag: 'Serial' as const, after: after.map((key) => TaskKey.make(key)), needs: 'Result' as const }
    : { _tag: 'Independent' as const }) as Of<typeof PartDraft>['order'],
  why: Rationale.make('One attempt.'),
  labels: [],
  artifact: { _tag: 'None' as const },
})

const openPartition = (journal: Journal, keys: readonly (readonly [string, readonly string[]])[]) =>
  Effect.gen(function* () {
    const working = yield* toWorking(journal)
    const project = yield* readOpenProject(journal)
    const { key: _ignored, ...draft } = draftFor(project, parent)
    const stage = draft.stage
    return yield* Effect.result(ownerInput(journal, {
      read: working.state.read,
      line: 'Task',
      key: parent,
      move: 'open',
      input: {
        _tag: 'Partition',
        ...draft,
        partition: {
          why: 'One part each.',
          reviewFit: 'One review.',
          parts: keys.map(([key, after]) => partOf(key, after, stage)),
        },
      },
    }))
  })

test('opening a Partition whose part reuses the parent key is refused without creating the parent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const refused = yield* openPartition(journal, [['task:tree', []]])
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidInput', why: expect.stringMatching(/distinct task key/u) },
    })
    expect((yield* readOpenProject(journal)).tasks.has(parent)).toBe(false)
  })))),
)

test('opening a Partition whose Serial part references itself is refused without creating the parent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const refused = yield* openPartition(journal, [['task:a', ['task:a']]])
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidInput', why: expect.stringMatching(/Serial order must name earlier distinct parts/u) },
    })
    expect((yield* readOpenProject(journal)).tasks.has(parent)).toBe(false)
  })))),
)

test('opening a Partition whose Serial parts form a two-part cycle is refused without creating the parent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const refused = yield* openPartition(journal, [['task:a', ['task:b']], ['task:b', ['task:a']]])
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidInput', why: expect.stringMatching(/Serial order must name earlier distinct parts/u) },
    })
    expect((yield* readOpenProject(journal)).tasks.has(parent)).toBe(false)
  })))),
)

test('opening a Partition whose Serial parts form a three-part cycle is refused without creating the parent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const refused = yield* openPartition(journal, [
      ['task:a', ['task:c']],
      ['task:b', ['task:a']],
      ['task:c', ['task:b']],
    ])
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidInput', why: expect.stringMatching(/Serial order must name earlier distinct parts/u) },
    })
    expect((yield* readOpenProject(journal)).tasks.has(parent)).toBe(false)
  })))),
)

test('opening a Partition with an acyclic Serial chain succeeds', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openPartition(journal, [
      ['task:a', []],
      ['task:b', ['task:a']],
      ['task:c', ['task:b']],
    ])
    expect(opened._tag).toBe('Success')
    expect((yield* readOpenProject(journal)).tasks.has(parent)).toBe(true)
  })))),
)

const itemLabel = (item: string) => Schema.decodeUnknownSync(Label)({ name: 'Item', value: item })
const modeLabel = Schema.decodeUnknownSync(Label)({ name: 'mode', value: 'incremental' })
const runBudget = { tokens: { _tag: 'Limited' as const, max: TokenCount.make(1000) }, minutes: { _tag: 'Unlimited' as const } }
const labeledPart = (task: Of<typeof TaskKey>, item: string) => ({
  task, name: 'Item ' + item, summary: { lead: 'Do ' + item + '.', points: ['Do ' + item + '.'] }, brief: 'Do ' + item + '.',
  stage: 'Work', reviewer: 'role:pipeline', labels: [itemLabel(item)], artifact: { _tag: 'None' as const },
  order: { _tag: 'Independent' as const }, why: 'One item.',
})
const labeledPlan = (...parts: readonly ReturnType<typeof labeledPart>[]) => ({
  why: 'The change set names each item once.',
  reviewFit: 'One review reads the changed and carried items together.',
  parts,
})
const labeledRunProject = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, name: 'Refresh the deliverable',
    summary: { lead: 'Refresh each item and report it.', points: ['Each item is reported with its evidence.'] },
    brief: 'Work the item the change set names.', standards: [], labels: ['Item', 'mode'],
    ...stagesAndRelations(direction, [
      { name: 'Change set', role: direction.stages[0]!.role, brief: 'Compute the change set and report each item.' },
      { name: 'Work', role: direction.stages[0]!.role, brief: 'Do the changed item.' },
    ]),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})
const openLabeledRun = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, ...parts: readonly ReturnType<typeof labeledPart>[]
) => Effect.gen(function* () {
  const { key: _ignored, ...draft } = draftFor(project, key)
  return yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft, name: 'Labeled run',
      summary: { lead: 'Refresh the changed items.', points: ['Refresh the changed items.'] },
      brief: 'Refresh the changed items.', labels: [modeLabel], artifact: { _tag: 'None' },
      run: { _tag: 'Run', basis: { _tag: 'None' }, budget: runBudget, concurrency: ConcurrencyLimit.make(2) },
      partition: labeledPlan(...parts),
    },
  })
})

test('opening a Partition merges a part’s labels over its parent’s labels on the child', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* labeledRunProject(journal)
    const run = TaskKey.make('task:labels-run')
    const item = TaskKey.make('task:labels-item')
    const opened = (yield* openLabeledRun(journal, project, run, labeledPart(item, 'A'))).state
    expect(opened.tasks.get(item)?.labels).toEqual(
      expect.arrayContaining([{ name: 'Item', value: 'A' }, { name: 'mode', value: 'incremental' }]),
    )
  })))),
)

test('re-splitting a parent with mutated labels on an existing child key is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* labeledRunProject(journal)
    const run = TaskKey.make('task:facts-run')
    const item = TaskKey.make('task:facts-item')
    const opened = (yield* openLabeledRun(journal, project, run, labeledPart(item, 'A'))).state
    const fresh = TaskKey.make('task:facts-fresh')
    const resplit = yield* Effect.result(ownerInput(journal, {
      line: 'Task', key: run, read: opened.read, move: 'split',
      input: labeledPlan(labeledPart(item, 'B'), labeledPart(fresh, 'C')),
    }))
    expect(resplit).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidInput', why: expect.stringContaining('Use a fresh key for a changed part') },
    })
    expect((yield* readOpenProject(journal)).tasks.get(item)?.labels).toEqual(
      expect.arrayContaining([{ name: 'Item', value: 'A' }, { name: 'mode', value: 'incremental' }]),
    )
  })))),
)

const rootLine = { line: 'Task', key: taskKey } as const
const staffAuthority = Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session } as const) })
const stageNames = ['Plan the change', 'Make the change', 'Check the result', 'Record the work', 'Hand it over'] as const
const tooBigReport = { reason: 'TooBig', why: 'The brief spans separate changes.' } as const

const splitProject = (journal: Journal, stageCount = 3) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, [
      ...stageNames.slice(0, stageCount).map((name) => ({ name, role: direction.stages[0]!.role })),
      { name: 'Pipeline stage', role: pipeline.key },
    ]),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})

const splitPart = (key: string, after: readonly typeof TaskKey.Type[] = []) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  stage: 'Plan the change', reviewer: 'role:pipeline', order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const },
  why: 'This work fits the assigned staff model.',
  labels: [], artifact: { _tag: 'None' as const },
})

const splitPlan = (...parts: readonly ReturnType<typeof splitPart>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})

const firstSplit = (journal: Journal, project: Project, partition: ReturnType<typeof splitPlan>, read = project.read) => {
  const { key, ...draft } = draftFor(project)
  return ownerInput(journal, {
    read, ...rootLine, key, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })
}

const beginPart = (journal: Journal, project: Project, key: typeof TaskKey.Type, read = project.read) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read, input: {} })

const setupRaisedFirstChild = (journal: Journal) => Effect.gen(function* () {
  const project = yield* splitProject(journal)
  const sent = yield* send(journal, project.read)
  const raised = yield* projectReportCommand(journal, taskKey, sent.state.read, Bun.YAML.stringify(tooBigReport)).pipe(staffAuthority)
  const first = splitPart('first'), third = splitPart('third')
  const second = splitPart('second', [first.task])
  const split = yield* ownerInput(journal, { ...rootLine, read: raised.state.read, move: 'split', input: splitPlan(first, second, third) })
  const raisedChild = yield* projectReportCommand(journal, first.task, split.state.read, Bun.YAML.stringify(tooBigReport)).pipe(staffAuthority)
  return { first, second, third, state: raisedChild.state }
})

const setupDroppedFirstChild = (journal: Journal) => Effect.gen(function* () {
  const { first, second, third, state } = yield* setupRaisedFirstChild(journal)
  const dropped = yield* staffInput(journal, {
    line: 'Task', key: first.task, read: state.read, move: 'drop',
    input: { why: 'The sender will replace this part.' },
  })
  return { first, second, third, state: dropped.state }
})

test('raising TooBig on a Sent task enters Raised with a Brief cause', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal)
    const sent = yield* send(journal, project.read)
    const raised = yield* projectReportCommand(journal, taskKey, sent.state.read, Bun.YAML.stringify(tooBigReport)).pipe(staffAuthority)
    expect(raised.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Brief', why: tooBigReport.why }, retained: { _tag: 'NoResult' },
    })
  })))),
)

test('splitting a raised root task as non-sender staff is refused with WrongActor', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal)
    const sent = yield* send(journal, project.read)
    const raised = yield* projectReportCommand(journal, taskKey, sent.state.read, Bun.YAML.stringify(tooBigReport)).pipe(staffAuthority)
    const first = splitPart('first'), third = splitPart('third')
    const second = splitPart('second', [first.task])
    const request = { ...rootLine, read: raised.state.read, move: 'split', input: splitPlan(first, second, third) }
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(staffInput(journal, request)))).code).toBe('WrongActor')
  })))),
)

test('dropping a raised child part as the owner instead of its sender is refused with WrongActor', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { first, state } = yield* setupRaisedFirstChild(journal)
    const droppedInput = { line: 'Task', key: first.task, read: state.read, move: 'drop', input: { why: 'The sender will replace this part.' } }
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(ownerInput(journal, droppedInput)))).code).toBe('WrongActor')
  })))),
)

test('starting a serial part whose predecessor was dropped is refused with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { second, state } = yield* setupDroppedFirstChild(journal)
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(beginPart(journal, state, second.task)))).code).toBe('WrongMove')
  })))),
)

test('re-splitting a parent marks omitted parts Replaced while preserving parentOf', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { first, second, third, state } = yield* setupDroppedFirstChild(journal)
    const replacement = splitPart('second-without-first')
    const changed = yield* ownerInput(journal, { ...rootLine, read: state.read, move: 'split', input: splitPlan(replacement, third) })
    expect(changed.state.tasks.get(first.task)?.phase._tag).toBe('Dropped')
    expect(taskMembership(changed.state, changed.state.tasks.get(first.task)!)).toBe('Replaced')
    expect(parentOf(changed.state, first.task)?.key).toBe(taskKey)
    expect(changed.state.tasks.get(first.task)).not.toHaveProperty('parent')
    expect(taskMembership(changed.state, changed.state.tasks.get(second.task)!)).toBe('Replaced')
  })))),
)

test('a replacement part opened by a re-split can enter Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { third, state } = yield* setupDroppedFirstChild(journal)
    const replacement = splitPart('second-without-first')
    const changed = yield* ownerInput(journal, { ...rootLine, read: state.read, move: 'split', input: splitPlan(replacement, third) })
    const working = yield* beginPart(journal, changed.state, replacement.task)
    expect(working.state.tasks.get(replacement.task)?.phase._tag).toBe('Working')
  })))),
)

test('a partition submission rolls back the entire transaction when appending a child part fails', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal, 5)
    const initial = splitPlan(splitPart('left'), splitPart('right'))
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec(`CREATE TRIGGER fail_child BEFORE INSERT ON project_event WHEN NEW.number = ${project.read + 2}
        BEGIN SELECT RAISE(ABORT, 'interrupted split test'); END`)
      expect(Result.getOrThrow(Result.flip(yield* Effect.result(firstSplit(journal, project, initial)))).code).toBe('Unavailable')
      expect(yield* journal.eventsAfter(project.read)).toEqual([])
      db.exec('DROP TRIGGER fail_child')
    } finally { db.close() }
  })))),
)

test('splitting a fourth-level part into a fifth level is refused without appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* splitProject(journal, 5)
    project = (yield* firstSplit(journal, project, splitPlan(splitPart('left'), splitPart('right')))).state
    const nested = (parentKey: string, from: number) => staffInput(journal, {
      line: 'Task', key: 'task:' + parentKey, read: project.read, move: 'split',
      input: splitPlan(splitPart('left-' + from), splitPart('right-' + from)),
    })
    project = (yield* nested('left', 3)).state
    project = (yield* nested('left-3', 2)).state
    const refused = yield* Effect.result(nested('left-2', 1))
    expect(Result.getOrThrow(Result.flip(refused)).why).toContain('at most four levels')
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
  })))),
)

const setupJoinedSplit = (journal: Journal) => Effect.gen(function* () {
  const project = yield* splitProject(journal, 4)
  const right = splitPart('right')
  const split = (yield* firstSplit(journal, project, splitPlan(splitPart('one'), splitPart('two'), right))).state
  const firstRead = split.read
  const joined = (yield* ownerInput(journal, {
    ...rootLine, read: split.read, move: 'joinParts', input: splitPlan(splitPart('left'), right),
  })).state
  return { firstRead, state: joined }
})

test('joinParts opens only the new part while keeping an unchanged child intact', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal, 4)
    const right = splitPart('right')
    const split = (yield* firstSplit(journal, project, splitPlan(splitPart('one'), splitPart('two'), right))).state
    const beforeJoin = split.tasks.get(right.task)
    const result = yield* ownerInput(journal, {
      ...rootLine, read: split.read, move: 'joinParts', input: splitPlan(splitPart('left'), right),
    })
    expect(result.following).toHaveLength(1)
    expect(result.state.tasks.get(right.task)).toEqual(beforeJoin)
  })))),
)

test('redistribute submitted against a stale read position is refused with Stale', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { firstRead } = yield* setupJoinedSplit(journal)
    const refused = yield* Effect.result(ownerInput(journal, {
      ...rootLine, read: firstRead, move: 'redistribute', input: splitPlan(splitPart('three'), splitPart('four')),
    }))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('Stale')
  })))),
)

test('redistribute that changes the number of parts is refused with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* setupJoinedSplit(journal)
    const refused = yield* Effect.result(ownerInput(journal, {
      ...rootLine, read: state.read, move: 'redistribute',
      input: splitPlan(splitPart('three'), splitPart('four'), splitPart('five')),
    }))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('InvalidInput')
  })))),
)

test('joinParts that does not reduce the number of parts is refused with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* setupJoinedSplit(journal)
    const refused = yield* Effect.result(ownerInput(journal, {
      ...rootLine, read: state.read, move: 'joinParts', input: splitPlan(splitPart('three'), splitPart('four')),
    }))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('InvalidInput')
  })))),
)

test('redistribute with unchanged part keys is refused with InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* setupJoinedSplit(journal)
    const newBoundary = splitPlan(splitPart('three'), splitPart('four'))
    const redistributed = (yield* ownerInput(journal, { ...rootLine, read: state.read, move: 'redistribute', input: newBoundary })).state
    const refused = yield* Effect.result(ownerInput(journal, { ...rootLine, read: redistributed.read, move: 'redistribute', input: newBoundary }))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('InvalidInput')
  })))),
)

test('re-splitting a parent without keeping a Working part is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* setupJoinedSplit(journal)
    const newBoundary = splitPlan(splitPart('three'), splitPart('four'))
    const redistributed = (yield* ownerInput(journal, { ...rootLine, read: state.read, move: 'redistribute', input: newBoundary })).state
    const working = (yield* beginPart(journal, redistributed, newBoundary.parts[0]!.task)).state
    const replaceBusy = yield* Effect.result(ownerInput(journal, {
      ...rootLine, read: working.read, move: 'split', input: splitPlan(splitPart('new-left'), splitPart('new-right')),
    }))
    expect(Result.getOrThrow(Result.flip(replaceBusy)).why).toContain('Keep active and completed parts')
    expect(yield* journal.eventsAfter(working.read)).toEqual([])
  })))),
)

test('a meaning-based partition opens parts by stage role using the parent direction without stage-range fields', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal, 3)
    const first = { ...splitPart('meaning-first'), stage: 'Pipeline stage' }
    const second = splitPart('meaning-second')
    const opened = yield* firstSplit(journal, project, splitPlan(first, second))
    const root = opened.state.tasks.get(taskKey)!
    if (root.work._tag !== 'Parent') throw new Error('Expected a split parent')
    const taskRoleKey = (state: Project, key: Of<typeof TaskKey>) => {
      const task = state.tasks.get(key)!
      return task.direction.value.stages.find(({ name }) => name === task.stage)!.role
    }
    expect(root.work.partition.parts.map(({ task }) => [task, taskRoleKey(opened.state, task)]))
      .toEqual([[first.task, pipeline.key], [second.task, host.key]])
    const [child, sibling] = taskChildren(opened.state, root)
    expect(child?.direction).toEqual(root.direction)
    expect(child?.labels).toEqual(root.labels)
    expect(child ? taskRoleKey(opened.state, child.key) : undefined).toBe(pipeline.key)
    expect(child).not.toHaveProperty('stages')
    expect(child).not.toHaveProperty('attachments')
    expect(child).not.toHaveProperty('omitted')
    expect(sibling ? taskRoleKey(opened.state, sibling.key) : undefined).toBe(host.key)
    expect(child?.direction.value.stages).toEqual(root.direction.value.stages)
  })))),
)

test('a part opened on a non-host stage role can enter Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal, 3)
    const first = { ...splitPart('meaning-first'), stage: 'Pipeline stage' }
    const second = splitPart('meaning-second')
    const opened = yield* firstSplit(journal, project, splitPlan(first, second))
    const working = (yield* beginPart(journal, opened.state, first.task)).state
    expect(working.tasks.get(first.task)?.phase._tag).toBe('Working')
  })))),
)

test('redistributing a partition cannot change an existing child’s own fields', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* splitProject(journal)
    const one = splitPart('one')
    const two = splitPart('two')
    const split = (yield* firstSplit(journal, project, splitPlan(one, two))).state
    const changed = { ...one, summary: { lead: 'A different goal.', points: ['A different goal.'] }, brief: 'A different goal.' }
    const reordered = { ...two, order: { _tag: 'Serial' as const, after: [one.task], needs: 'Result' as const } }
    const refused = yield* Effect.result(ownerInput(journal, {
      ...rootLine, read: split.read, move: 'redistribute', input: splitPlan(changed, reordered),
    }))
    expect(Result.getOrThrow(Result.flip(refused)).code).toBe('InvalidInput')
    expect(String(split.tasks.get(one.task)?.brief)).toBe('Complete the part.')
    expect(yield* journal.eventsAfter(split.read)).toEqual([])
  })))),
)
