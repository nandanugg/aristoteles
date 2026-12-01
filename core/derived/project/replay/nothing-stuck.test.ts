// Brief 7 S5: nothing stuck by design (B30). The three new model witnesses are read here, and
// the runtime paths they claim are replayed against the engine: a proposed partition that
// closes a loop is refused, a held command guard is refused rather than waited on, and every
// wait names who ends it and why.
import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { open, ownerInput, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { draftFor, promptDirection, taskKey, toWorking } from '../../../../src/store/task.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { runTaskCommands, type TaskCommands } from '../../../effects/project-commands.ts'
import { Direction, Goal, Name, Part, Rationale, RoleKey, TaskKey, type Of } from '../../../schema/project.ts'
import { dependencyCycle } from '../../../state/task-tree.ts'
import { readTrace, registeredChecks } from './driver.ts'

const root = resolve(import.meta.dir, '../../../..')
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (check: string, kind: typeof kinds[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
const stateOf = (check: string, kind: typeof kinds[number]) => fixture(check, kind).states.map(({ state }) => state)
const mapOf = (value: unknown) => {
  if (!(value instanceof Map)) throw new Error('Expected an ITF map')
  return value
}
const tasks = ['First', 'Second', 'Third']

// dependencyCycle: the mutant admits an edge that closes a loop; the good instances never do.
test('the dependency witnesses keep every task off itself except the mutant', () => {
  const check = 'dependencyCycle'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  const waits = (depends: ReadonlyMap<string, unknown>, from: string, to: string, depth = 3): boolean => {
    const next = depends.get(from)
    if (!Array.isArray(next)) return false
    if (next.includes(to)) return true
    return depth > 0 && next.some((mid) => waits(depends, String(mid), to, depth - 1))
  }
  const cyclic = (state: Readonly<Record<string, unknown>>) => {
    const depends = mapOf(state.depends) as ReadonlyMap<string, unknown>
    return tasks.some((task) => waits(depends, task, task))
  }
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind)) expect(cyclic(state)).toBe(false)
  expect(stateOf(check, 'mutant').some(cyclic)).toBe(true)
})

// holdWhileWaiting: the good witnesses never hold a resource while waiting; the mutant does,
// with the same holder's real (non-empty) hold still in place.
test('the hold witnesses show the release before the wait', () => {
  const check = 'holdWhileWaiting'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  const heldWhileWaiting = (state: Readonly<Record<string, unknown>>) => {
    const holds = mapOf(state.holds)
    const status = mapOf(state.status)
    return [...status].flatMap(([holder, phase]) =>
      phase === 'Waiting' && holds.get(holder) !== 'Empty'
        ? [{ holder: String(holder), holds: holds.get(holder) }] : [])
  }
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind))
      expect(heldWhileWaiting(state)).toEqual([])
  const broken = stateOf(check, 'mutant').flatMap(heldWhileWaiting)
  expect(broken.length).toBeGreaterThan(0)
  // The mutant waits while it still holds a slot/group/guard, not while empty.
  expect(broken.every(({ holds }) =>
    typeof holds === 'object' && holds !== null && 'tag' in holds && holds.tag === 'Holds')).toBe(true)
  // The fault witness exercised the release before the wait: First waited empty, then took the
  // Group that the crashed Second had held.
  const fault = stateOf(check, 'fault')
  expect(fault.some((state) => mapOf(state.status).get('First') === 'Waiting' &&
    mapOf(state.holds).get('First') === 'Empty')).toBe(true)
  expect(fault.some((state) => {
    const holding = mapOf(state.holds).get('First')
    return typeof holding === 'object' && holding !== null && 'tag' in holding &&
      holding.tag === 'Holds' && holding.value === 'Group'
  })).toBe(true)
})

// noDeadEnds: every waiting state owes its move and every stuck task is shown; only the
// mutant moves a task into the state nobody owes.
test('the dead-end witnesses name an owner and a move, and only the mutant blocks', () => {
  const check = 'noDeadEnds'
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(check, kind).modelRevision)).size).toBe(1)
  const blocked = (state: Readonly<Record<string, unknown>>) =>
    [...(mapOf(state.phase) as ReadonlyMap<string, unknown>).values()].includes('Blocked')
  for (const kind of ['success', 'fault'] as const)
    for (const state of stateOf(check, kind)) {
      expect(blocked(state)).toBe(false)
      const shown = state.shown as ReadonlyArray<readonly [string, string]>
      for (const [task, stuck] of mapOf(state.stuck) as ReadonlyMap<string, unknown>) {
        if (typeof stuck !== 'object' || stuck === null || !('tag' in stuck) || stuck.tag !== 'Stuck') continue
        expect(shown).toContainEqual([task, (stuck as unknown as { readonly value: string }).value])
      }
    }
  expect(stateOf(check, 'mutant').some(blocked)).toBe(true)
  // The mutant reaches the blocked state through the real line walk, not a separate action.
  expect(fixture(check, 'mutant').states.some(({ action, state }) => action === 'advance' && blocked(state))).toBe(true)
})

// The guard the split seam uses: the parent edge and every Serial edge, read as one graph.
test('the partition guard names the key that closes a loop and admits a chain', () => {
  const part = (task: string, after: readonly string[] = []) => ({
    task: TaskKey.make(task), name: Name.make('Part ' + task.replace('task:', '')), goal: Goal.make('Do the part.'),
    role: RoleKey.make('role:writer'),
    order: after.length
      ? { _tag: 'Serial' as const, after: after.map((key) => TaskKey.make(key)), needs: 'Result' as const }
      : { _tag: 'Independent' as const },
    why: Rationale.make('One attempt.'),
  }) as Of<typeof Part>
  const parent = TaskKey.make('task:parent')
  expect(dependencyCycle(parent, [part('task:a'), part('task:b')])).toBeUndefined()
  expect(dependencyCycle(parent, [part('task:a'), part('task:b', ['task:a'])])).toBeUndefined()
  expect(dependencyCycle(parent, [part('task:a', ['task:a'])])).toBe(TaskKey.make('task:a'))
  expect(dependencyCycle(parent, [part('task:a'), part('task:b', ['task:c']), part('task:c', ['task:b'])]))
    .not.toBeUndefined()
  expect(dependencyCycle(parent, [
    part('task:a', ['task:b']), part('task:b', ['task:c']), part('task:c', ['task:a']),
  ])).not.toBeUndefined()
})

const partOf = (task: string, after: readonly string[], role: Of<typeof RoleKey>): Of<typeof Part> => ({
  task: TaskKey.make(task), name: Name.make('Part ' + task.replace('task:', '')), goal: Goal.make('Do the part.'), role,
  order: (after.length
    ? { _tag: 'Serial' as const, after: after.map((key) => TaskKey.make(key)), needs: 'Result' as const }
    : { _tag: 'Independent' as const }) as Of<typeof Part>['order'],
  why: Rationale.make('One attempt.'),
})

test('the engine refuses a self part and a loop when the partition is proposed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const project = yield* readOpenProject(journal)
    const role = [...project.roles.values()][0]!.key
    const parent = TaskKey.make('task:tree')
    const { key: ignored, ...draft } = draftFor(project, parent)
    const submit = (keys: readonly (readonly [string, readonly string[]])[]) => ownerInput(journal, {
      read: working.state.read, line: 'Task', key: parent, move: 'open',
      input: {
        _tag: 'Partition', ...draft,
        partition: { why: 'One part each.', reviewFit: 'One review.', parts: keys.map(([key, after]) => partOf(key, after, role)) },
      },
    })
    const cases = [
      [['task:tree', []]],
      [['task:a', ['task:a']]],
      [['task:a', ['task:b']], ['task:b', ['task:a']]],
      [['task:a', ['task:c']], ['task:b', ['task:a']], ['task:c', ['task:b']]],
    ] as const
    for (const keys of cases) {
      const refused = yield* Effect.result(submit(keys))
      expect(refused._tag).toBe('Failure')
      if (refused._tag === 'Failure') expect(refused.failure.why).toContain('depend on itself or around a loop')
    }
    const after = yield* readOpenProject(journal)
    expect(after.tasks.has(parent)).toBe(false)
    const chain = yield* Effect.result(submit([['task:a', []], ['task:b', ['task:a']], ['task:c', ['task:b']]]))
    expect(chain._tag).toBe('Success')
  })))),
)

const commandDirection = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [{ ...standard.rules[0]!, name: 'Observed', text: 'The marker holds.', verification: { _tag: 'Command', text } }],
  })),
})

// The held guard is refused, never waited on; once released, the issued receipt runs once and
// its capture settles the next run.
test('a held command guard is refused, and the released receipt runs once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, commandDirection('cat marker'))
    const ready = (yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: working.state.read, move: 'next',
      input: { attempt: 1, summary: 'Wrote the marker' },
    })).state
    const commands: TaskCommands = {
      files: () => Effect.void,
      read: () => Effect.succeed({ _tag: 'NotStarted' }),
      reserve: () => Effect.succeed({ _tag: 'Exists' }),
      save: () => Effect.void,
      run: () => Effect.die(new Error('A held guard must not run the command.')),
    }
    const held = yield* Effect.result(runTaskCommands(journal, taskKey, commands))
    expect(held).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(yield* journal.eventsAfter(ready.read)).toEqual([])
    const once = yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))
    expect(once.event.from).toBe('ReadyToReview')
    const twice = yield* readOpenProject(journal)
    expect(twice.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
    yield* Effect.result(runTaskCommands(journal, taskKey, liveTaskCommands(directory)))
    expect((yield* readOpenProject(journal)).read).toBe(twice.read)
  })))),
)
