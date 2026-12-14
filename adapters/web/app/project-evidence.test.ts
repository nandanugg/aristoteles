import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Evidence } from '../../../core/schema/project.ts'
import { reviewEvidence } from './project-evidence.ts'

const words = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(words).join(' ')
  if (node && typeof node === 'object' && 'props' in node) {
    const vnode = node as {
      readonly type?: unknown
      readonly props?: { readonly children?: unknown }
    }
    if (typeof vnode.type === 'function')
      return words((vnode.type as (props: unknown) => unknown)(vnode.props))
    return words(vnode.props?.children)
  }
  return ''
}

test('a command citation shows the part that captured it', () => {
  const evidence = Schema.decodeUnknownSync(Evidence)({
    source: { _tag: 'Part', task: 'task:part', doneIn: 3 },
    observed: { _tag: 'CommandOutput', command: { _tag: 'Command', text: 'bun test' }, exit: 0, stdout: 'ok', stderr: '' },
  })
  const shown = words(reviewEvidence({ evidence }))
  expect(shown).toContain('task:part')
  expect(shown).toContain('Done at 3')
})

test('a citation names the artifact it observed', () => {
  const evidence = Schema.decodeUnknownSync(Evidence)({
    source: { _tag: 'Artifact', name: 'Report' },
    observed: { _tag: 'Quote', file: 'report.md', lines: { first: 1, last: 1 }, text: 'published' },
  })
  expect(words(reviewEvidence({ evidence }))).toContain('artifact Report')
})

test('a command citation from this review shows no part', () => {
  const evidence = Schema.decodeUnknownSync(Evidence)({
    source: { _tag: 'None' },
    observed: { _tag: 'CommandOutput', command: { _tag: 'Command', text: 'bun test' }, exit: 0, stdout: 'ok', stderr: '' },
  })
  expect(words(reviewEvidence({ evidence }))).not.toContain('Done at')
})
