import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../actions/staff-session.ts'
import {
  Brief, ConcurrencyLimit, Direction, Label, Name, PartDraft, Rationale, RoleKey, Summary, TaskKey, TokenCount,
  Words, type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { create, open, ownerInput, withJournal } from '../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, toWorking } from '../../src/store/task.probe.ts'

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
