import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { open, withJournal } from '../../src/store/project.probe.ts'
import { taskKey, toWorking } from '../../src/store/task.probe.ts'
import { dropRequiresFinding } from './app/task.ts'

test('a Working stop request does not ask for the finding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const task = working.state.tasks.get(taskKey)!
    expect(dropRequiresFinding(working.state, task)).toBe(false)
  })))),
)
