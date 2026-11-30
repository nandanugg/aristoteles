import { describe, expect, test } from 'bun:test'
import { Result } from 'effect'
import { dropFindingFromForm } from './app/task.ts'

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
