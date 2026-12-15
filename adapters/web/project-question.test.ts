import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import {
  EventNumber, Markdown, Question, QuestionKey, type Project,
} from '../../core/schema/project.ts'
import { questionCard } from './app/project-question.ts'

const walk = (node: unknown, visit: (vnode: VNode<Record<string, unknown>>) => void): void => {
  if (Array.isArray(node)) { for (const item of node) walk(item, visit); return }
  if (node === null || typeof node !== 'object') return
  const vnode = node as VNode<Record<string, unknown>>
  visit(vnode)
  if (typeof vnode.type === 'function') {
    walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props), visit)
    return
  }
  walk(toChildArray(vnode.props?.children ?? []), visit)
}

const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}

const project = { tasks: new Map(), proposals: new Map() } as unknown as Project
const question = Schema.decodeUnknownSync(Question)({
  key: QuestionKey.make('question:fixture'),
  from: { _tag: 'Human' },
  to: { _tag: 'Human' },
  text: Markdown.make('Which wording should the work use?'),
  expects: { _tag: 'OneChoice', options: ['Keep', 'Change'] },
  changedIn: EventNumber.make(1),
  state: { _tag: 'Open' },
})

describe('project question card', () => {
  test('is read-only, names the question and its choices, and says to tell the host', () => {
    const view = questionCard({
      key: EventNumber.make(1), question, owner: { _tag: 'Project' }, project,
    })
    const tags: string[] = []
    walk(view, (vnode) => { if (typeof vnode.type === 'string') tags.push(vnode.type) })
    expect(tags.filter((tag) => ['form', 'input', 'select', 'textarea', 'button'].includes(tag))).toEqual([])
    expect(renderedText(view)).toContain('Which wording should the work use?')
    expect(renderedText(view)).toContain('Keep')
    expect(renderedText(view)).toContain('Change')
    expect(renderedText(view)).toContain('tell the host')
  })
})
