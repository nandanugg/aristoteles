import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Rule } from './direction.ts'
import { criterionMultiset } from './guidance.ts'

const rule = Schema.decodeUnknownSync(Rule)({
  _tag: 'Rule', name: 'Clear wording', brief: 'Use clear wording.',
  verification: { _tag: 'Prompt', question: 'Is the result clear?',
    source: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' } },
  knownBreaks: [], examples: {
    holds: [{ _tag: 'MadeUp', text: 'The result is clear.' }],
    breaks: [{ _tag: 'MadeUp', text: 'The result is unclear.' }],
  },
})
const reworded = Schema.decodeUnknownSync(Rule)({
  ...rule, brief: 'Make the result clear and concise.',
})

describe('criterionMultiset', () => {
  test('a reworded rule at one standard position is one rewrite, not an addition plus a removal', () => {
    const after = reworded
    const diff = criterionMultiset([rule], [after], {
      before: ['Clear wording\u00000'], after: ['Clear wording\u00000'],
    })
    expect(diff.rewritten).toEqual([{ was: rule, now: after }])
    // A rewrite is listed once as a pair, never again as an addition or removal.
    expect(diff.changed).toEqual([])
    expect(diff.removed).toEqual([])
    expect(diff.unaffected).toEqual([])
  })

  test('rules in different standard positions are an addition and a removal', () => {
    const after = reworded
    const diff = criterionMultiset([rule], [after], {
      before: ['Clear wording\u00000'], after: ['Clear wording\u00001'],
    })
    expect(diff.rewritten).toEqual([])
    expect(diff.changed).toEqual([after])
    expect(diff.removed).toEqual([rule])
  })
})
