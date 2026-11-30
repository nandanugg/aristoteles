import { describe, expect, it } from 'bun:test'
import { blocksOf, inlineOf } from '../app/markdown.ts'

describe('markdown display parsing', () => {
  it('keeps headings, lists, quotes and fenced code as text blocks', () => {
    expect(blocksOf('# Plan\n\n- one\n- two\n\n> note\n\n```ts\n<a>\n```')).toEqual([
      { kind: 'heading', level: 1, text: 'Plan' },
      { kind: 'list', ordered: false, items: ['one', 'two'] },
      { kind: 'quote', text: 'note' },
      { kind: 'code', text: '<a>' },
    ])
  })

  it('renders only safe links as links and leaves unsafe destinations as text', () => {
    expect(inlineOf('[docs](https://example.test) [bad](javascript:alert(1))')).toEqual([
      { kind: 'link', href: 'https://example.test', children: [{ kind: 'text', text: 'docs' }] },
      { kind: 'text', text: ' [bad](javascript:alert(1))' },
    ])
  })
})
