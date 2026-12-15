import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { RelayedActDraft, Submission } from '../../../schema/project.ts'

// R19: a relayed act applies its recorded move at once; it carries no risk or ask
// judgement. The checked shape refuses an extra risk field on the move or the payload.

const decode = Schema.decodeUnknownResult(RelayedActDraft, { onExcessProperty: 'error' })
const direct = { key: 'act:retry', words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' } } as const
const drop = { key: 'act:drop', words: 'Drop it.', move: { _tag: 'Drop', task: 'task:sample', why: 'Stopped.', found: { _tag: 'None' } } } as const
const partition = {
  why: 'Divide the work.', reviewFit: 'Both parts are small.', parts: [{
    task: 'task:child', name: 'Child', summary: { lead: 'Work its part.', points: ['Work its part.'] }, brief: 'Work its part.', stage: 'Write', reviewer: 'role:pipeline',
    order: { _tag: 'Independent' }, why: 'Separate brief.',
    labels: [], artifact: { _tag: 'None' as const },
  }],
} as const
const split = {
  key: 'act:split', words: 'Split it.', move: { _tag: 'Split', task: 'task:parent', partition },
} as const
const risk = { _tag: 'Major', why: 'This changes the plan.' } as const

test('a direct move decodes without any risk judgement', () => {
  expect(Result.isSuccess(decode(direct))).toBe(true)
  expect(Result.isSuccess(decode(drop))).toBe(true)
  expect(Result.isSuccess(decode(split))).toBe(true)
  expect(Result.isFailure(decode({ ...direct, risk }))).toBe(true)
  expect(Result.isFailure(decode({ ...drop, move: { ...drop.move, risk } }))).toBe(true)
  expect(Result.isFailure(decode({ ...split, move: { ...split.move, risk } }))).toBe(true)
})

test('the submission wire refuses an extra risk judgement before the fold', () => {
  const wire = (input: object) => ({
    read: 1, line: 'Act', key: 'act:retry', move: 'relay', input,
  })
  const refused = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' }, risk }))
  expect(Result.isFailure(refused)).toBe(true)
  expect(Result.isSuccess(Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' } })))).toBe(true)
})

test('a valid act keeps its checked wire shape', () => {
  const encodedDirect = Result.getOrThrow(decode(direct))
  const encodedDrop = Result.getOrThrow(decode(drop))
  const encodedSplit = Result.getOrThrow(decode(split))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDirect))).toBe(JSON.stringify(direct))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDrop))).toBe(JSON.stringify(drop))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedSplit))).toBe(JSON.stringify(split))
})
