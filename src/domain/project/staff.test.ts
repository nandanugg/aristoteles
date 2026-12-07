import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Pane, Runner, Thread, runnerId } from './staff.ts'

test('the one runner resolver names a pane by id and a thread by environment/thread', () => {
  const pane = Schema.decodeUnknownSync(Pane)({ _tag: 'Pane', id: '%3' })
  const thread = Schema.decodeUnknownSync(Thread)({ _tag: 'Thread', thread: 'thread-1', environment: 'environment-1' })
  expect(String(runnerId(pane))).toBe('%3')
  expect(String(runnerId(thread))).toBe('environment-1/thread-1')
  expect(Schema.is(Runner)(pane)).toBe(true)
  expect(Schema.is(Runner)(thread)).toBe(true)
})
