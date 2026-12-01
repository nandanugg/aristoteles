/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { StaffSessionKey } from '../../../core/schema/project.ts'
import { TerminalInput } from '../../../core/schema/terminal.ts'
import { inputTokens, newHistoryText, terminalChunks, type InputToken } from './project-terminal.ts'

const session = StaffSessionKey.make('session:test')
const utf8 = (text: string) => new TextEncoder().encode(text).length
const decode = Schema.decodeUnknownSync(TerminalInput)
const writes = (tokens: readonly InputToken[]) =>
  tokens.flatMap((token) => token._tag === 'Write' ? [token.text] : [])

describe('a paste over one checked Write', () => {
  test('is split into messages the transport accepts, in UTF-8 boundaries', () => {
    const text = 'x'.repeat(9000)
    const chunks = terminalChunks(text)

    expect(chunks.map(utf8)).toEqual([8192, 808])
    expect(chunks.join('')).toBe(text)
    for (const chunk of chunks) expect(() => decode(chunk)).not.toThrow()
  })

  test('never splits a multi-byte character', () => {
    const emoji = '😀'.repeat(5000)
    const chunks = terminalChunks(emoji)

    expect(chunks.map(utf8)).toEqual([8192, 8192, 3616])
    expect(chunks.join('')).toBe(emoji)
    for (const chunk of chunks) {
      expect(utf8(chunk)).toBeLessThanOrEqual(8192)
      expect(chunk).not.toContain('\uFFFD')
      expect(() => decode(chunk)).not.toThrow()
    }

    const straddle = 'a'.repeat(8190) + '😀' + 'b'
    expect(terminalChunks(straddle).map(String)).toEqual(['a'.repeat(8190), '😀b'])
  })

  test('becomes the Write messages of an xterm bracketed paste', () => {
    const text = 'Z'.repeat(9000)
    const tokens = inputTokens(session, '\x1b[200~' + text + '\x1b[201~')

    expect(tokens.every((token) => token._tag === 'Write')).toBe(true)
    expect(writes(tokens).join('')).toBe(text)
    expect(writes(tokens).map(utf8)).toEqual([8192, 808])
  })
})

describe('typed keys', () => {
  test('stay literal and become named keys where the transport has one', () => {
    expect(inputTokens(session, 'echo hi\r')).toMatchObject([
      { _tag: 'Write', text: 'echo hi' },
      { _tag: 'Key', key: 'Enter' },
    ])
    expect(inputTokens(session, 'a\tb\x03\x1b[5~')).toMatchObject([
      { _tag: 'Write', text: 'a' },
      { _tag: 'Key', key: 'Tab' },
      { _tag: 'Write', text: 'b' },
      { _tag: 'Key', key: 'CtrlC' },
      { _tag: 'Key', key: 'PageUp' },
    ])
    expect(inputTokens(session, '\x00\x01')).toEqual([])
  })
})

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
