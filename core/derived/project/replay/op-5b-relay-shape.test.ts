import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { RelayedActDraft, Submission } from '../../../schema/project.ts'

// Brief 8 / L10: the risk judgement belongs to the judged Split target itself, so a direct or
// ask target cannot carry one and a split cannot omit it. The checked shape refuses the
// impossible pair at decode rather than admitting it to the fold.

const decode = Schema.decodeUnknownResult(RelayedActDraft, { onExcessProperty: 'error' })
const direct = { key: 'act:end', words: 'End the project.', target: { _tag: 'End' } } as const
const ask = { key: 'act:drop', words: 'Drop it.', target: { _tag: 'Drop', task: 'task:sample', why: 'Stopped.', found: { _tag: 'None' } } } as const
const partition = {
  why: 'Divide the work.', reviewFit: 'Both parts are small.', parts: [{
    task: 'task:child', name: 'Child', goal: 'Work its part.', role: 'role:host',
    order: { _tag: 'Independent' }, why: 'Separate goal.', facts: [],
  }],
} as const
const risk = { _tag: 'Risky', why: 'This changes the plan.' } as const
const judged = {
  key: 'act:split', words: 'Split it.', target: { _tag: 'Split', task: 'task:parent', partition, risk },
} as const

test('a direct or ask target decodes only without a judgement', () => {
  expect(Result.isSuccess(decode(direct))).toBe(true)
  expect(Result.isSuccess(decode(ask))).toBe(true)
  expect(Result.isFailure(decode({ ...direct, risk: { _tag: 'Direct' } }))).toBe(true)
  expect(Result.isFailure(decode({ ...ask, risk }))).toBe(true)
})

test('the split target decodes only with its own judgement', () => {
  const unjudged = { ...judged, target: { _tag: 'Split', task: 'task:parent', partition } }
  expect(Result.isFailure(decode(unjudged))).toBe(true)
  expect(Result.isSuccess(decode({ ...judged, target: { ...judged.target, risk: { _tag: 'Direct' } } }))).toBe(true)
  expect(Result.isSuccess(decode(judged))).toBe(true)
})

test('the submission wire refuses the impossible pair before the fold', () => {
  const wire = (input: object) => ({
    read: 1, line: 'Act', key: 'act:end', move: 'relay', input,
  })
  const refused = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'End the project.', target: { _tag: 'End' }, risk: { _tag: 'Direct' } }))
  expect(Result.isFailure(refused)).toBe(true)
  const unjudged = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Split it.', target: { _tag: 'Split', task: 'task:parent', partition } }))
  expect(Result.isFailure(unjudged)).toBe(true)
  expect(Result.isSuccess(Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'End the project.', target: { _tag: 'End' } })))).toBe(true)
})

test('a valid act keeps its checked wire shape', () => {
  const encodedDirect = Result.getOrThrow(decode(direct))
  const encodedAsk = Result.getOrThrow(decode(ask))
  const encodedJudged = Result.getOrThrow(decode(judged))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDirect))).toBe(JSON.stringify(direct))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedAsk))).toBe(JSON.stringify(ask))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedJudged))).toBe(JSON.stringify(judged))
})
