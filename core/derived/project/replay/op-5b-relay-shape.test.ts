import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { RelayedActDraft, Submission } from '../../../schema/project.ts'

// Review 9 finding 11 / brief 5 relay boundary: the shared checked shape carries the dependency
// on the target, so an impossible risk/target pair is refused at decode rather than admitted by
// the fold. Format 48's valid wire shapes still decode and encode unchanged.

const decode = Schema.decodeUnknownResult(RelayedActDraft, { onExcessProperty: 'error' })
const direct = { key: 'act:end', words: 'End the project.', target: { _tag: 'End' } } as const
const ask = { key: 'act:drop', words: 'Drop it.', target: { _tag: 'Drop', task: 'task:sample', why: 'Stopped.', found: { _tag: 'None' } } } as const
const judged = {
  key: 'act:split', words: 'Split it.', target: { _tag: 'Split', task: 'task:parent', partition: {
    why: 'Divide the work.', reviewFit: 'Both parts are small.', parts: [{
      task: 'task:child', name: 'Child', goal: 'Work its part.', role: 'role:host',
      order: { _tag: 'Independent' }, why: 'Separate goal.',
    }],
  } },
} as const
const risk = { _tag: 'Risky', why: 'This changes the plan.' } as const

test('a direct or ask target decodes only without a judgement', () => {
  expect(Result.isSuccess(decode(direct))).toBe(true)
  expect(Result.isSuccess(decode(ask))).toBe(true)
  expect(Result.isFailure(decode({ ...direct, risk: { _tag: 'Direct' } }))).toBe(true)
  expect(Result.isFailure(decode({ ...ask, risk }))).toBe(true)
})

test('the judged split decodes only with a judgement', () => {
  expect(Result.isFailure(decode(judged))).toBe(true)
  expect(Result.isSuccess(decode({ ...judged, risk: { _tag: 'Direct' } }))).toBe(true)
  expect(Result.isSuccess(decode({ ...judged, risk }))).toBe(true)
})

test('the submission wire refuses the impossible pair before the fold', () => {
  const wire = (input: object) => ({
    read: 1, line: 'Act', key: 'act:end', move: 'relay', input,
  })
  const refused = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'End the project.', target: { _tag: 'End' }, risk: { _tag: 'Direct' } }))
  expect(Result.isFailure(refused)).toBe(true)
  const unjudged = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Split it.', target: judged.target }))
  expect(Result.isFailure(unjudged)).toBe(true)
  expect(Result.isSuccess(Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'End the project.', target: { _tag: 'End' } })))).toBe(true)
})

test('a valid act keeps its format 48 wire shape', () => {
  const encodedDirect = Result.getOrThrow(decode(direct))
  const encodedAsk = Result.getOrThrow(decode(ask))
  const encodedJudged = Result.getOrThrow(decode({ ...judged, risk }))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDirect))).toBe(JSON.stringify(direct))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedAsk))).toBe(JSON.stringify(ask))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedJudged))).toBe(JSON.stringify({ ...judged, risk }))
})
