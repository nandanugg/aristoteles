import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { STEP_TIMEOUT, stepTimeout, submissionConflict } from './browser/project-walkthrough.check.js'

// W57's stale answer is the only console error the walkthrough allows. The allowance must name
// the submission URL and Chromium's own 409 line, so an unrelated app error containing
// `409`/`Conflict` cannot keep a broken walkthrough green.
test('the walkthrough allows only Chromium’s exact submission 409 console line', () => {
  const expected = {
    kind: 'console',
    detail: 'Failed to load resource: the server responded with a status of 409 (Conflict)',
    url: 'http://127.0.0.1:1234/api/project/submissions',
  }
  expect(submissionConflict(expected)).toBe(true)
  expect(submissionConflict({ ...expected, detail: 'Conflict: review probe unrelated console error' })).toBe(false)
  expect(submissionConflict({ ...expected, detail: '409 Conflict' })).toBe(false)
  expect(submissionConflict({ ...expected, url: 'http://127.0.0.1:1234/api/project/events' })).toBe(false)
  expect(submissionConflict({ ...expected, url: undefined })).toBe(false)
  expect(submissionConflict({ ...expected, url: '' })).toBe(false)
  expect(submissionConflict({ kind: 'response', status: 409, url: expected.url })).toBe(false)
})

// Pin both halves of the harness wiring: the step budget helper, and the actual W57/W37a/W24
// step declarations. A future hard-coded STEP_TIMEOUT or broad W57 allowance fails here rather
// than waiting for a rare walkthrough failure.
test('the walkthrough keeps the 5 s default, declares 15 s for CLI steps and uses the W57 allow', () => {
  expect(STEP_TIMEOUT).toBe(5000)
  expect(stepTimeout()).toBe(5000)
  expect(stepTimeout({ timeout: 15000 })).toBe(15000)
  const source = readFileSync(new URL('./project-walkthrough.test.js', import.meta.url), 'utf8')
  const stepSource = (name) => {
    const start = source.indexOf(`browser.step('${name}'`)
    const end = source.indexOf('browser.step(', start + 1)
    return source.slice(start, end < 0 ? undefined : end)
  }
  for (const name of ['W24 activation', 'W37a task-again-raise'])
    expect(stepSource(name)).toContain('}, { timeout: 15000 })')
  const w57 = stepSource('W57 stale-refusal')
  expect(w57).toContain('allow: [submissionConflict]')
  expect(w57).toContain('timeout: 15000')
  expect(w57).not.toMatch(/allow:\s*\[[^\]]*failure\./u)
  expect(w57).not.toMatch(/allow:\s*\[[^\]]*409/u)
})
