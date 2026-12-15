import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { RelayedActDraft, Submission } from '../../../schema/project.ts'

// Brief 8 / L10: the risk judgement belongs to the judged Split move itself, so a direct or
// ask move cannot carry one and a split cannot omit it. The checked shape refuses the
// impossible pair at decode rather than admitting it to the fold.

const decode = Schema.decodeUnknownResult(RelayedActDraft, { onExcessProperty: 'error' })
const direct = { key: 'act:retry', words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' } } as const
const ask = { key: 'act:drop', words: 'Drop it.', move: { _tag: 'Drop', task: 'task:sample', why: 'Stopped.', found: { _tag: 'None' } } } as const
const partition = {
  why: 'Divide the work.', reviewFit: 'Both parts are small.', parts: [{
    task: 'task:child', name: 'Child', summary: { lead: 'Work its part.', points: ['Work its part.'] }, brief: 'Work its part.', stage: 'Write', reviewer: 'role:pipeline',
    order: { _tag: 'Independent' }, why: 'Separate brief.',
    labels: [], artifact: { _tag: 'None' as const },
  }],
} as const
const risk = { _tag: 'Risky', why: 'This changes the plan.' } as const
const judged = {
  key: 'act:split', words: 'Split it.', move: { _tag: 'Split', task: 'task:parent', partition, risk },
} as const

test('a direct or ask move decodes only without a judgement', () => {
  expect(Result.isSuccess(decode(direct))).toBe(true)
  expect(Result.isSuccess(decode(ask))).toBe(true)
  expect(Result.isFailure(decode({ ...direct, risk: { _tag: 'Direct' } }))).toBe(true)
  expect(Result.isFailure(decode({ ...ask, risk }))).toBe(true)
})

test('the split move decodes only with its own judgement', () => {
  const unjudged = { ...judged, move: { _tag: 'Split', task: 'task:parent', partition } }
  expect(Result.isFailure(decode(unjudged))).toBe(true)
  expect(Result.isSuccess(decode({ ...judged, move: { ...judged.move, risk: { _tag: 'Direct' } } }))).toBe(true)
  expect(Result.isSuccess(decode(judged))).toBe(true)
})

test('the submission wire refuses the impossible pair before the fold', () => {
  const wire = (input: object) => ({
    read: 1, line: 'Act', key: 'act:retry', move: 'relay', input,
  })
  const refused = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' }, risk: { _tag: 'Direct' } }))
  expect(Result.isFailure(refused)).toBe(true)
  const unjudged = Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Split it.', move: { _tag: 'Split', task: 'task:parent', partition } }))
  expect(Result.isFailure(unjudged)).toBe(true)
  expect(Result.isSuccess(Schema.decodeUnknownResult(Submission, { onExcessProperty: 'error' })(
    wire({ words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' } })))).toBe(true)
})

test('a valid act keeps its checked wire shape', () => {
  const encodedDirect = Result.getOrThrow(decode(direct))
  const encodedAsk = Result.getOrThrow(decode(ask))
  const encodedJudged = Result.getOrThrow(decode(judged))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDirect))).toBe(JSON.stringify(direct))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedAsk))).toBe(JSON.stringify(ask))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedJudged))).toBe(JSON.stringify(judged))
})
