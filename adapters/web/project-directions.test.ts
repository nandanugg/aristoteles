import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Rule } from '../../core/schema/project.ts'
import { breakingLineIndex, outputCount } from './app/project-directions.ts'

const rule = () => Schema.decodeUnknownSync(Rule)({
  _tag: 'Rule', name: 'Readable result', text: 'Use clear wording.',
  verification: { _tag: 'Prompt', question: 'Is the result clear?',
    source: { _tag: 'Quote', file: 'artifact', lines: { first: 1, last: 1 }, text: '7' } },
  knownBreaks: [], examples: {
    holds: [{ _tag: 'MadeUp', text: 'Use a clear result.' }],
    breaks: [{ _tag: 'MadeUp', text: 'Done, details omitted.' }],
  },
})

test('counts paired outputs from the domain rule evidence', () => {
  expect(outputCount(rule())).toBe(1)
})

test('retains an unmatched domain example row', () => {
  const current = rule()
  expect(outputCount({
    ...current,
    examples: { holds: [...current.examples.holds, ...current.examples.holds], breaks: current.examples.breaks },
  })).toBe(2)
})

test('marks the first failing line that differs from its passing pair', () => {
  expect(breakingLineIndex('Use a clear result.', 'Done, details omitted.')).toBe(0)
  expect(breakingLineIndex('one\ntwo\nthree', 'one\ntwo changed\nthree')).toBe(1)
})

test('does not mark a line when the paired examples agree', () => {
  expect(breakingLineIndex('same', 'same')).toBe(-1)
})
