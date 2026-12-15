/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import { noHistory } from '../../../core/state/history.ts'
import { Direction, Project, Role, Summary } from '../../../core/schema/project.ts'
import { workCanvas, type WorkCanvasProps } from './work-canvas.ts'

const role = (key: string, name: string): Role =>
  Schema.decodeUnknownSync(Role)({
    key: 'role:' + key, name, icon: `https://example.test/roles/${key}.svg`,
  })
const hostRole = role('host', 'Host')
const pipelineRole = role('pipeline', 'Pipeline')
const makerRole = role('maker', 'Maker')

const summary = Schema.decodeUnknownSync(Summary)({
  lead: 'Do the work.', points: ['Leave a clear result.'],
})
const responsibility = {
  number: 1,
  value: {
    summary,
    introduction: 'Do the work.',
    duties: ['Do the work.'],
  },
}

const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  name: 'Flow',
  summary,
  brief: 'A test direction.',
  source: { _tag: 'Local' },
  labels: [],
  artifacts: [],
  stages: [{ name: 'Do', role: makerRole.key, brief: 'Do the stage.', where: { _tag: 'Project' } }],
  relations: [],
  standards: [],
})

const attempt = {
  number: 1,
  actor: { _tag: 'Session', key: 'session:' + '1'.repeat(32) },
  where: 'Session',
  feedback: { _tag: 'None' },
  contract: { _tag: 'None' },
  retryLimit: 1,
  operations: [],
}
const workingPhase = {
  _tag: 'Working', attempt, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}

const leaf = (key: string, phase: unknown) => ({
  key,
  name: key,
  summary: { lead: key + ' summary.', points: [key + ' point.'] },
  brief: key + ' brief.',
  stage: 'Do',
  reviewer: pipelineRole.key,
  responsibility,
  reviewerResponsibility: responsibility,
  direction: { number: 1, value: direction },
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn: 1,
  work: { _tag: 'Leaf' },
  phase,
})

const projectOf = (
  tasks: readonly unknown[],
  roles: Readonly<{ readonly work?: readonly Role[]; readonly removed?: readonly Role[] }> = {},
): Project =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: {
      host: hostRole, pipeline: pipelineRole,
      work: roles.work ?? [makerRole], removed: roles.removed ?? [],
    },
    openedIn: 1,
    proposals: [],
    sessions: [],
    tasks,
    questions: [],
    acts: [],
    phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
    changedIn: 1,
    read: 1,
  })

// Call the view function returned by the public factory with a minimal hooks context, so
// rendering the tree needs no browser DOM. Preact's bundled browser build mangles these
// option and component keys, so the fake vnode uses its short names.
const renderCanvas = (props: WorkCanvasProps): unknown => {
  const factory = workCanvas(props) as VNode<Record<string, unknown>>
  const view = factory.type as (props: Record<string, unknown>) => unknown
  const component = {
    props: factory.props,
    __h: [] as unknown[],
    __v: { __m: [0, 0], __: null },
    setState: () => {},
  }
  const internal = options as unknown as {
    __r?: (node: unknown) => void
    __s?: boolean
    diffed?: (node: unknown) => void
  }
  const node = { ...factory, __c: component }
  const prior = internal.__s
  internal.__s = true
  try {
    internal.__r?.(node)
    return view(factory.props)
  } finally {
    internal.__s = prior
    internal.diffed?.(node)
  }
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

const find = (node: unknown, match: (props: Record<string, unknown>) => boolean): Record<string, unknown>[] => {
  const found: Record<string, unknown>[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    if (match(vnode.props ?? {})) found.push(vnode.props ?? {})
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(node)
  return found
}

const canvasProps = (project: Project): WorkCanvasProps => ({
  project,
  history: noHistory,
  events: [],
  ticketFilter: null,
  openTask: () => {},
  openStack: () => {},
})

const removedRoleProject = (tasks: readonly unknown[]) =>
  projectOf(tasks, { work: [], removed: [makerRole] })

test('workCanvas draws a removed role card for a role finishing work', () => {
  const project = removedRoleProject([leaf('task:work', workingPhase)])
  const view = renderCanvas(canvasProps(project))
  const cards = find(view, (props) =>
    String(props.class ?? '').split(' ').includes('removed') &&
    props['data-role-key'] === String(makerRole.key))
  expect(cards).toHaveLength(1)
})

test('workCanvas labels a removed role with its finishing task count', () => {
  const project = removedRoleProject([leaf('task:work', workingPhase)])
  expect(renderedText(renderCanvas(canvasProps(project)))).toContain('Removed · finishing 1 task')
})

test('workCanvas draws the tasks placed at a removed role', () => {
  const project = removedRoleProject([leaf('task:work', workingPhase)])
  const view = renderCanvas(canvasProps(project))
  expect(find(view, (props) => props['data-task-key'] === 'task:work')).toHaveLength(1)
})

test('workCanvas omits a removed role with no finishing work', () => {
  const project = removedRoleProject([])
  const view = renderCanvas(canvasProps(project))
  expect(find(view, (props) => props['data-role-key'] === String(makerRole.key))).toHaveLength(0)
})

test('workCanvas draws a placed task as a card', () => {
  const project = projectOf([leaf('task:work', workingPhase)])
  const view = renderCanvas(canvasProps(project))
  expect(find(view, (props) => props['data-task-key'] === 'task:work' && String(props.class ?? '').includes('tcard')))
    .toHaveLength(1)
})

test('workCanvas rejects a task at a role the project does not have', () => {
  const project = projectOf([leaf('task:orphan', workingPhase)], { work: [], removed: [] })
  expect(() => renderCanvas(canvasProps(project))).toThrow('A current task names a role the project does not have')
})
