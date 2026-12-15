import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { readOpenProject } from '../actions/staff-session.ts'
import { Brief, Name, PartDraft, Rationale, RoleKey, Summary, TaskKey, Words, type Of } from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { open, ownerInput, withJournal } from '../../src/store/project.probe.ts'
import { draftFor, toWorking } from '../../src/store/task.probe.ts'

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
