// Planning material stays local: nothing under plan/ may be tracked by git.
import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'

test('no tracked file lives under plan/', () => {
  const tracked = execFileSync('git', ['ls-files', '--', 'plan'], { encoding: 'utf8' }).trim()
  expect(tracked).toBe('')
})
