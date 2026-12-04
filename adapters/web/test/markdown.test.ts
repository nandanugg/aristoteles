import { describe, expect, it } from 'bun:test'
import { toChildArray, type VNode } from 'preact'
import { inline, markdown } from '../app/markdown.ts'

// A factory returns the component's own node; read the component's output to inspect the tree.
const rendered = (node: VNode): VNode =>
  typeof node.type === 'function'
    ? (node.type as (props: unknown) => VNode)(node.props)
    : node
const childrenOf = (node: VNode): Array<VNode | string> =>
  toChildArray(rendered(node).props.children) as Array<VNode | string>
const tagOf = (node: VNode | string | undefined) => !node || typeof node === 'string' ? '' : node.type

describe('markdown display parsing', () => {
  it('keeps headings, lists, quotes and fenced code as text blocks', () => {
    const blocks = childrenOf(markdown({ text: '# Plan\n\n- one\n- two\n\n> note\n\n```ts\n<a>\n```' }))
    expect(blocks.map((node) => typeof node === 'string' ? node : node.type)).toEqual([
      'h3', 'ul', 'blockquote', 'pre',
    ])
    const code = blocks[3]
    expect(tagOf(childrenOf(code as VNode)[0])).toBe('code')
  })

  it('renders only safe links as links and leaves unsafe destinations as text', () => {
    const content = childrenOf(inline({ text: '[docs](https://example.test) [bad](javascript:alert(1))' }))
    const link = content[0]
    expect(tagOf(link)).toBe('a')
    expect(!link || typeof link === 'string' || !('href' in link.props) ? '' : link.props.href).toBe('https://example.test')
    expect(content[1]).toBe(' [bad](javascript:alert(1))')
  })
})
