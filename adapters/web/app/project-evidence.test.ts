import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Evidence } from '../../../core/schema/project.ts'
import { ReviewEvidence } from './project-evidence.ts'

const words = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(words).join(' ')
  if (node && typeof node === 'object' && 'props' in node) {
    const props = (node as { readonly props?: { readonly children?: unknown } }).props
    return words(props?.children)
  }
  return ''
}

test('a command citation shows the part that captured it', () => {
  const evidence = Schema.decodeUnknownSync(Evidence)({
    _tag: 'CommandOutput', source: { _tag: 'Part', task: 'task:part', doneIn: 3 },
    command: { _tag: 'Command', text: 'bun test' }, exit: 0, stdout: 'ok', stderr: '',
  })
  const shown = words(ReviewEvidence({ evidence }))
  expect(shown).toContain('task:part')
  expect(shown).toContain('Done at 3')
})

test('a command citation from this review shows no part', () => {
  const evidence = Schema.decodeUnknownSync(Evidence)({
    _tag: 'CommandOutput', source: { _tag: 'None' },
    command: { _tag: 'Command', text: 'bun test' }, exit: 0, stdout: 'ok', stderr: '',
  })
  expect(words(ReviewEvidence({ evidence }))).not.toContain('Done at')
})
