// Unit tests of `Submission` wire decoding in `src/domain/project/events.ts`.
import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { Submission } from './events.ts'

test('Submission decodes an Act.relay wire payload without risk and refuses an excess risk property', () => {
  const risk = { _tag: 'Major', why: 'This changes the plan.' } as const
  const wire = (input: object) => ({
    read: 1, line: 'Act', key: 'act:retry', move: 'relay', input,
  })
  const decode = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })
  expect(Result.isFailure(decode(wire({
    words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' }, risk,
  })))).toBe(true)
  expect(Result.isSuccess(decode(wire({
    words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' },
  })))).toBe(true)
})
