/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import {
  Address, Name, Project, ProposalValue, Role, Staff, StaffSessionKey, Subscription,
  rememberProjectGuidance, type Of,
} from '../../../core/schema/project.ts'
import { newHistoryText, terminalDialog } from './project-terminal.ts'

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


type HostNode = Readonly<{ type: unknown; props: Record<string, unknown> }>

const hookOptions = options as unknown as {
  __r?: (node: unknown) => void
  diffed?: (node: unknown) => void
  __s?: boolean
}

const expandNode = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(expandNode)
  if (node === null || typeof node !== 'object') return node
  const vnode = node as VNode<Record<string, unknown>>
  if (typeof vnode.type === 'function') {
    const component = {
      props: vnode.props,
      __h: [],
      __v: { __m: [0, 0], __: null },
      setState: () => {},
    }
    const fake = { ...vnode, __c: component }
    const prior = hookOptions.__s
    hookOptions.__s = true
    try {
      hookOptions.__r?.(fake)
      const rendered = (vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props)
      return expandNode(rendered)
    } finally {
      hookOptions.__s = prior
      hookOptions.diffed?.(fake)
    }
  }
  const props = vnode.props ?? {}
  if (props.children === undefined) return vnode
  return { ...vnode, props: { ...props, children: expandNode(props.children) } }
}

const findNodes = (root: unknown, match: (node: HostNode) => boolean): HostNode[] => {
  const found: HostNode[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    const props = vnode.props ?? {}
    const node = { type: vnode.type, props }
    if (match(node)) found.push(node)
    walk(toChildArray(props.children ?? []))
  }
  walk(root)
  return found
}

const textOf = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    return textOf(vnode.props?.children ?? '')
  }
  return ''
}

const role = (key: string, name: string) => Schema.decodeUnknownSync(Role)({
  key: 'role:' + key, name, icon: `https://example.test/roles/${key}.svg`,
})
const hostRole = role('host', 'Host')
const pipelineRole = role('pipeline', 'Pipeline')
const workerRole = role('worker', 'Worker')
const sessionKey = StaffSessionKey.make('session:' + '1'.repeat(32))
const subscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
  sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
})
const worker = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:worker', name: 'Worker', model: 'test-model', launch: 'agent',
  brief: { _tag: 'None' }, subagents: { _tag: 'None' }, roles: [workerRole.key],
  why: 'Works.', subscription: subscription.key, checks: [{ _tag: 'Started' }],
})
const guidance = new Map<Of<typeof Name>, ProposalValue>([
  [Name.make('Staffing/staffing@1'), {
    _tag: 'Staffing', staff: new Map([[worker.key, worker]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  }],
])

const terminalFixture = (): Project => {
  const project = Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
    openedIn: 1, proposals: [], tasks: [], questions: [], acts: [],
    sessions: [{
      _tag: 'Live', key: sessionKey, staff: worker.key, staffedIn: 1, startedIn: 1, changedIn: 1,
      address: { _tag: 'Pane', id: Address.Pane.make('%2') },
    }],
    phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
    changedIn: 20, read: 20,
  })
  rememberProjectGuidance(project, guidance)
  return project
}

test('the pane terminal dialog renders watch-only', () => {
  const project = terminalFixture()
  const view = terminalDialog({ project, sessionKey, onClose: () => {} })
  const tree = expandNode(view)
  const dialog = findNodes(tree, (node) => node.props.role === 'dialog')[0]!
  expect(dialog.props['aria-label']).toBe('Terminal · Worker')
  const bar = findNodes(dialog.props.children, (node) =>
    typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('term-bar'))[0]!
  expect(textOf(bar)).toContain('Worker · pane %2')
  expect(textOf(bar)).toContain('runs · connecting')
  expect(findNodes(dialog.props.children, (node) =>
    ['form', 'input', 'select', 'textarea'].includes(String(node.type)))).toHaveLength(0)
  expect(findNodes(dialog.props.children, (node) =>
    node.type === 'button' && /page up|page down|write|send/iu.test(String(node.props.title ?? node.props.children ?? ''))))
    .toHaveLength(0)
  const buttons = findNodes(dialog.props.children, (node) => node.type === 'button')
    .map((node) => String(node.props['aria-label'] ?? textOf(node)))
  expect(buttons).toEqual(expect.arrayContaining(['Close', 'Fit to box']))
})
