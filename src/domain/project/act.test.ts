// Unit tests of `RelayedActDraft` schema decoding and wire round-trip.
import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { RelayedActDraft } from './act.ts'

const decode = Schema.decodeUnknownResult(RelayedActDraft, { onExcessProperty: 'error' })
const direct = { key: 'act:retry', words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' } } as const
const drop = { key: 'act:drop', words: 'Drop it.', move: { _tag: 'Drop', task: 'task:sample', why: 'Stopped.', found: { _tag: 'None' } } } as const
const partition = {
  why: 'Divide the work.', reviewFit: 'Both parts are small.', parts: [{
    task: 'task:child', name: 'Child', summary: { lead: 'Work its part.', points: ['Work its part.'] },
    brief: 'Work its part.', stage: 'Write', reviewer: 'role:pipeline',
    order: { _tag: 'Independent' }, why: 'Separate brief.',
    labels: [], artifact: { _tag: 'None' as const },
  }],
} as const
const split = {
  key: 'act:split', words: 'Split it.', move: { _tag: 'Split', task: 'task:parent', partition },
} as const
const risk = { _tag: 'Major', why: 'This changes the plan.' } as const

test('RelayedActDraft decodes valid TryAgain, Drop, and Split drafts without a risk field', () => {
  expect(Result.isSuccess(decode(direct))).toBe(true)
  expect(Result.isSuccess(decode(drop))).toBe(true)
  expect(Result.isSuccess(decode(split))).toBe(true)
})

test('RelayedActDraft refuses an excess risk property on the outer draft or nested ActMove', () => {
  expect(Result.isFailure(decode({ ...direct, risk }))).toBe(true)
  expect(Result.isFailure(decode({ ...drop, move: { ...drop.move, risk } }))).toBe(true)
  expect(Result.isFailure(decode({ ...split, move: { ...split.move, risk } }))).toBe(true)
})

test('encoding a decoded RelayedActDraft round-trips identically to its wire JSON shape', () => {
  const encodedDirect = Result.getOrThrow(decode(direct))
  const encodedDrop = Result.getOrThrow(decode(drop))
  const encodedSplit = Result.getOrThrow(decode(split))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDirect))).toBe(JSON.stringify(direct))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDrop))).toBe(JSON.stringify(drop))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedSplit))).toBe(JSON.stringify(split))
})
