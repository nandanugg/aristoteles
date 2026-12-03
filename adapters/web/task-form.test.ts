import { describe, expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { open, withJournal } from '../../src/store/project.probe.ts'
import { taskKey, toWorking } from '../../src/store/task.probe.ts'
import { dropFindingFromForm, dropRequiresFinding } from './app/task.ts'

describe('drop finding form', () => {
  test('refuses a decimal line number beyond the shared safe-integer schema', () => {
    const parsed = dropFindingFromForm('NotStarted', 'src/main.ts', '9007199254740992', '9007199254740992', 'not present')

    expect(Result.isFailure(parsed)).toBe(true)
    if (Result.isFailure(parsed)) expect(parsed.failure).toMatchObject({ _tag: 'Refusal', code: 'InvalidInput' })
  })

  test('accepts a valid checked line range and refuses a reversed range', () => {
    const valid = dropFindingFromForm('Partly', 'src/main.ts', '1', '2', 'some work remains')
    const reversed = dropFindingFromForm('Partly', 'src/main.ts', '2', '1', 'some work remains')

    expect(Result.isSuccess(valid)).toBe(true)
    expect(Result.isFailure(reversed)).toBe(true)
  })
})

test('a Working stop request does not ask for the finding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const task = working.state.tasks.get(taskKey)!
    expect(dropRequiresFinding(working.state, task)).toBe(false)
  })))),
)
