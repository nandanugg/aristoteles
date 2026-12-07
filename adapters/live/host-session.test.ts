import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { currentAddress } from '../../core/services/project.ts'

test('the runner address comes from the environment, T3 Code first', async () => {
  const thread = await Effect.runPromise(currentAddress({ T3CODE_THREAD_ID: 'thread-1', TMUX_PANE: '%2' }))
  expect(thread._tag).toBe('Thread')
  expect(String(thread.id)).toBe('thread-1')
  const pane = await Effect.runPromise(currentAddress({ TMUX_PANE: '%2' }))
  expect(pane._tag).toBe('Pane')
  expect(String(pane.id)).toBe('%2')
  expect(await Effect.runPromise(Effect.result(currentAddress({})))).toMatchObject({
    _tag: 'Failure',
    failure: { code: 'Unavailable', why: 'Run this from a T3 Code thread or a tmux pane.' },
  })
})
