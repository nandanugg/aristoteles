import { expect, test } from 'bun:test'
import { submissionConflict } from './browser/project-walkthrough.check.js'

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
