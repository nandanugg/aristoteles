import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { currentRunner } from '../../core/services/project.ts'

test('the runner comes from the environment, T3 Code first, with its environment id', async () => {
  const home = mkdtempSync(join(tmpdir(), 't3-home-'))
  try {
    mkdirSync(join(home, 'userdata'))
    writeFileSync(join(home, 'userdata', 'environment-id'), 'environment-1\n')
    const thread = await Effect.runPromise(currentRunner({
      T3CODE_HOME: home, T3CODE_THREAD_ID: 'thread-1', TMUX_PANE: '%2',
    }))
    expect(thread._tag).toBe('Thread')
    if (thread._tag === 'Thread') {
      expect(String(thread.thread)).toBe('thread-1')
      expect(String(thread.environment)).toBe('environment-1')
    }
    const pane = await Effect.runPromise(currentRunner({ TMUX_PANE: '%2' }))
    expect(pane._tag).toBe('Pane')
    if (pane._tag === 'Pane') expect(String(pane.id)).toBe('%2')
    expect(await Effect.runPromise(Effect.result(currentRunner({})))).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'Unavailable', why: 'Run this from a T3 Code thread or a tmux pane.' },
    })
    expect(await Effect.runPromise(Effect.result(currentRunner({
      T3CODE_HOME: join(home, 'missing'), T3CODE_THREAD_ID: 'thread-1',
    })))).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'Unavailable', why: expect.stringContaining('environment id is missing') },
    })
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
