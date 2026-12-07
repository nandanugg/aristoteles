import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Pane, Runner, Thread } from './staff.ts'

test('the one runner resolver names a pane by id and a thread by environment/thread', () => {
  const pane = Schema.decodeUnknownSync(Pane)({ _tag: 'Pane', id: '%3' })
  const thread = Schema.decodeUnknownSync(Thread)({ _tag: 'Thread', thread: 'thread-1', environment: 'environment-1' })
  expect(Schema.is(Runner)(pane)).toBe(true)
  expect(Schema.is(Runner)(thread)).toBe(true)
  expect(String(thread.environment)).toBe('environment-1')
  expect(String(thread.thread)).toBe('thread-1')
})
