import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'bun:test'
import { observeBootstrap, paneObserved, stopBootstrap } from './bootstrap.ts'

// A private server is destroyed with its last pane, so a probe that lands during the
// teardown must read the session as gone. The fake owns the exact tmux replies that race
// reports; a real one cannot reproduce the timing on demand.
const key = '9'.repeat(32)
const withFakeTmux = <A>(run: (dir: string, reply: (text: string) => void) => A): A => {
  const root = mkdtempSync(join(tmpdir(), 'bootstrap-observe-'))
  const bin = join(root, 'bin')
  const state = join(root, 'stopped')
  const paneState = join(root, 'pane-stopped')
  const reply = join(root, 'reply')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh
case " $* " in
  *" list-panes "*) if [ -e '${state}' ]; then cat '${reply}' >&2; exit 1; fi; printf '0\\n'; exit 0;;
  *" display-message "*) if [ -e '${paneState}' ]; then cat '${reply}' >&2; exit 1; fi; printf '0\\n'; exit 0;;
  *" kill-session "*) : > '${state}'; exit 0;;
esac
exit 0
`, { mode: 0o700 })
  const previous = process.env.PATH
  process.env.PATH = bin + ':' + (previous ?? '')
  try {
    return run(root, (text) => writeFileSync(reply, text + '\n'))
  } finally {
    process.env.PATH = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('a stop confirms a pane whose server exits before the next probe', () => {
  for (const message of ['server exited unexpectedly', 'no current target']) {
    withFakeTmux((dir, reply) => {
      reply(message)
      expect(observeBootstrap(dir, key)).toBe('live')
      stopBootstrap(dir, key)
      expect(observeBootstrap(dir, key)).toBe('ended')
    })
  }
})

test('a probe that cannot read the session is unknown, not ended', () => {
  withFakeTmux((dir, reply) => {
    reply('error connecting to the server (Permission denied)')
    expect(observeBootstrap(dir, key)).toBe('live')
    stopBootstrap(dir, key)
    expect(observeBootstrap(dir, key)).toBe('unknown')
  })
})

test('a pane that cannot be found reads ended; other pane probe failures stay unknown', () => {
  withFakeTmux((dir, reply) => {
    const previous = process.env.TMUX
    try {
      process.env.TMUX = 'fake'
      expect(paneObserved('%1')).toBe('live')
      writeFileSync(join(dir, 'pane-stopped'), '')
      reply("can't find pane: %1")
      expect(paneObserved('%1')).toBe('ended')
      reply('error connecting to the server (Permission denied)')
      expect(paneObserved('%1')).toBe('unknown')
      delete process.env.TMUX
      expect(paneObserved('%1')).toBe('unknown')
    } finally {
      if (previous === undefined) delete process.env.TMUX
      else process.env.TMUX = previous
    }
  })
})
