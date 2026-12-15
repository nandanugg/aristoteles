/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { newHistoryText } from './project-terminal.ts'

describe("the pane's scrollback", () => {
  const history = (...args: Parameters<typeof newHistoryText>) => String(newHistoryText(...args))
  test('adds every row that grew at the end of the history', () => {
    expect(history([], ['a', 'b'], ['prompt'], ['prompt'])).toBe('a\nb\n')
    expect(history(['a'], ['a', 'b', 'c'], ['prompt'], ['prompt'])).toBe('b\nc\n')
    expect(history(['a', 'b'], ['a', 'b'], ['prompt'], ['prompt'])).toBe('')
  })

  test('adds the rows a capped history dropped from its head', () => {
    expect(history(['a', 'b', 'c'], ['b', 'c', 'd'], ['1', '2'], ['2', '3'])).toBe('d\n')
    expect(history(['', '', 'x'], ['', 'x', 'y'], ['1', '2'], ['2', '3'])).toBe('y\n')
  })

  test('falls back to the rows the screen shifted when the history restarted', () => {
    expect(history(['a', 'b'], ['x', 'y'], ['1', '2', '3'], ['2', '3', '4'])).toBe('y\n')
    expect(history(['a', 'b'], ['x', 'y'], ['1', '2', '3'], ['1', '2', '3'])).toBe('')
  })
})
