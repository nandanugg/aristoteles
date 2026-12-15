import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { toChildArray, type VNode } from 'preact'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Staff, projectStaffing } from '../../core/schema/project.ts'
import { create, open, staff, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { staffingView } from './app/project-staffing.ts'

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

const elementTags = (node: unknown): readonly string[] => {
  const tags: string[] = []
  walk(node, (vnode) => {
    if (typeof vnode.type === 'string') tags.push(vnode.type)
  })
  return tags
}

const elementLabels = (node: unknown): readonly string[] => {
  const labels: string[] = []
  walk(node, (vnode) => {
    const label = vnode.props?.['aria-label']
    if (typeof label === 'string') labels.push(label)
  })
  return labels
}

const forbidden = new Set(['form', 'input', 'select', 'textarea', 'button'])

test('the staffing view is read-only and shows every plan value', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const member = Schema.decodeUnknownSync(Staff)({
      ...staff,
      brief: { _tag: 'Present', text: 'Keep each answer under 200 lines.' },
    })
    const created = yield* create(journal, [], member)
    const active = yield* activateTasks(journal, created.state)
    yield* startFixtureSession(journal, active)
    const project = yield* readOpenProject(journal)
    expect(project.phase._tag).toBe('Started')
    const plan = projectStaffing(project)
    if (!plan) throw new Error('Expected the staffing plan')
    const view = staffingView({ plan, project })
    expect(elementTags(view).filter((tag) => forbidden.has(tag))).toEqual([])
    const text = renderedText(view)
    for (const words of [
      'Cost per one project', 'fixed · test', 'No estimate',
      'Worker', 'Model', 'test-model',
      'Launch command', 'agent',
      'Custom instruction', 'Keep each answer under 200 lines.',
      'Subscription', 'Allowed subagents', '2',
      'Subagent model', 'Subagent roles',
    ]) expect(text).toContain(words)
    expect(elementLabels(view)).toContain('Assigned roles')
    expect(text).toContain('host')
    expect(text).toContain('pipeline')

    const none = Schema.decodeUnknownSync(Staff)({ ...member, brief: { _tag: 'None' } })
    const nonePlan = {
      ...plan,
      staff: new Map([...plan.staff].map(([key, value]) => [key, key === member.key ? none : value])),
    }
    const noneView = staffingView({ plan: nonePlan, project })
    expect(elementTags(noneView).filter((tag) => forbidden.has(tag))).toEqual([])
    const noneText = renderedText(noneView)
    expect(noneText).toContain('Custom instruction')
    expect(noneText).toContain('None')
  }))),
))
