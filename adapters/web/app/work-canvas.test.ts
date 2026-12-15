/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import { historyWithSnapshot, noHistory, withLatestVersions } from '../../../core/state/history.ts'
import {
  Direction, Name, Project, ProposalValue, Role, RoleKey, Staff, Summary, TaskKey,
  type Of,
} from '../../../core/schema/project.ts'
import { ticketColour } from './ticket-colour.ts'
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

// ---- Live canvas fixtures, mount harness and interaction claims

const checkerRole = role('checker', 'Checker')
const verifierRole = role('verifier', 'Verifier')
const sessionKey = 'session:' + '1'.repeat(32)
const evidence = {
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: 'output', lines: { first: 1, last: 1 }, text: '7' },
}
const attemptResult = {
  _tag: 'Attempt' as const, answer: 'Result', files: [], reportedIn: 2,
  attempt, found: { _tag: 'None' }, state: { _tag: 'None' },
}
const sentPhase = {
  _tag: 'Sent' as const, feedback: { _tag: 'None' as const }, previous: { _tag: 'None' as const },
  lastAttempt: { _tag: 'None' as const },
}
const readyPhase = (basis: unknown = { _tag: 'None' }) => ({
  _tag: 'ReadyToReview' as const, result: attemptResult, basis,
})
const reviewingPhase = (assignment: unknown = { _tag: 'Waiting', queuedIn: 1 }, basis: unknown = { _tag: 'None' }) => ({
  _tag: 'Reviewing' as const, result: attemptResult, outcomes: [], basis, assignment,
})
const assigned = { _tag: 'Assigned' as const, actor: { _tag: 'Session' as const, key: sessionKey }, queuedIn: 1 }
const raisedWrong = {
  _tag: 'Raised' as const, attempt: { _tag: 'None' as const },
  cause: { _tag: 'Work' as const, reason: 'WrongTask' as const, evidence: [evidence] },
  fix: { _tag: 'Unassessed' as const }, found: { _tag: 'None' as const },
  retained: { _tag: 'NoResult' as const },
}

const stage = (name: string, owner: Role) => ({
  name, role: owner.key, brief: `${name} brief.`, where: { _tag: 'Project' as const },
})
const relation = (
  name: string, from: string, to: string, kind: 'Delegation' | 'Completion', lead: string,
) => ({
  name, from, to, kind,
  summary: { lead, points: [`${name} point.`] },
  handsOver: 'PRIVATE HANDSOVER', expectsBack: 'PRIVATE EXPECTSBACK',
})
const flowDirection = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Flow', summary, brief: 'A test direction.',
  source: { _tag: 'Local' }, labels: [], artifacts: [],
  stages: [
    stage('Write', hostRole), stage('Make', makerRole),
    stage('Check', pipelineRole), stage('Side', hostRole), stage('Verify', checkerRole),
  ],
  relations: [
    relation('Hand to maker', 'Write', 'Make', 'Delegation', 'Hand work to the maker.'),
    relation('Write review', 'Write', 'Check', 'Completion', 'Review the written work.'),
    relation('Make review', 'Make', 'Check', 'Completion', 'Review the made work.'),
    relation('Make verify', 'Make', 'Verify', 'Completion', 'Verify the made work.'),
  ],
  standards: [],
})

const roleGuidance = (owner: Role, lead: string, points: readonly string[]) =>
  Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role',
    change: {
      _tag: 'Added', name: String(owner.name), icon: owner.icon,
      summary: { lead, points }, introduction: 'PRIVATE ROLE INTRODUCTION', duties: ['PRIVATE ROLE DUTY'],
    },
  })
const staffFor = (workRoles: readonly Role[]) => Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:worker', name: 'Worker', model: 'test-model', launch: 'agent',
  brief: { _tag: 'Present', text: 'PRIVATE STAFF DETAIL' }, subagents: { _tag: 'None' },
  roles: [hostRole.key, pipelineRole.key, ...workRoles.map((one) => one.key)],
  why: 'Works.', subscription: 'subscription:local', checks: [{ _tag: 'Started' }],
})
const flowHistory = (
  workRoles: readonly Role[] = [makerRole],
  directionValue = flowDirection,
) => {
  const staffMember = staffFor(workRoles)
  const snapshot = new Map<Of<typeof Name>, ProposalValue>([
    [Name.make(`Direction/${String(directionValue.name)}@1`), directionValue],
    [Name.make('Role/role:host@1'), roleGuidance(hostRole, 'Turns words into work.', ['The host opens a task.'])],
    [Name.make('Role/role:pipeline@1'), roleGuidance(pipelineRole, 'Judges every raised problem.', ['The pipeline sends the fix to the right place.'])],
    ...workRoles.map((one) => [Name.make(`Role/${String(one.key)}@1`),
      roleGuidance(one, `Handles ${String(one.name)} work.`, [`${String(one.name)} leaves a clear result.`])] as const),
    [Name.make('Staffing/staffing@1'), {
      _tag: 'Staffing',
      staff: new Map([[staffMember.key, staffMember]]),
      subscriptions: new Map(),
    }],
  ])
  return withLatestVersions(historyWithSnapshot(noHistory, snapshot))
}

const flowLeaf = (input: {
  readonly key: string
  readonly name?: string
  readonly stage?: string
  readonly reviewer?: Of<typeof RoleKey>
  readonly direction?: Direction
  readonly phase: unknown
  readonly changedIn?: number
}) => ({
  key: input.key,
  name: input.name ?? input.key,
  summary: { lead: `${input.name ?? input.key} summary lead.`, points: ['A clear result.'] },
  brief: 'PRIVATE TASK BRIEF.',
  stage: input.stage ?? 'Make',
  reviewer: input.reviewer ?? pipelineRole.key,
  responsibility,
  reviewerResponsibility: responsibility,
  direction: { number: 1, value: input.direction ?? flowDirection },
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn: input.changedIn ?? 1,
  work: { _tag: 'Leaf' },
  phase: input.phase,
})

const flowProject = (
  tasks: readonly unknown[],
  workRoles: readonly Role[] = [makerRole],
): Project => projectOf(tasks, { work: workRoles })

const propsFor = (
  project: Project,
  over: Partial<WorkCanvasProps> = {},
): WorkCanvasProps => ({
  project,
  history: flowHistory(over.ticketFilter === undefined ? [makerRole] : [makerRole]),
  events: [],
  ticketFilter: null,
  openTask: () => {},
  openStack: () => {},
  ...over,
})

interface MountedCanvas {
  readonly component: { __H: { __: unknown[]; __h: unknown[] } }
  readonly find: (match: (props: Record<string, unknown>) => boolean) => Record<string, unknown>[]
  readonly text: () => string
  readonly setSvgRef: (fake: unknown) => void
  readonly runEffects: () => void
}

const mountCanvas = (props: WorkCanvasProps): MountedCanvas => {
  const factory = workCanvas(props) as VNode<Record<string, unknown>>
  const view = factory.type as (input: Record<string, unknown>) => unknown
  const component = {
    props: factory.props,
    __H: { __: [] as unknown[], __h: [] as unknown[] },
    __h: [] as unknown[],
    __v: { __m: [0, 0], __: null },
    setState: () => { render() },
  }
  const internal = options as unknown as {
    __r?: (node: unknown) => void
    __s?: boolean
  }
  let tree: unknown
  const render = (effects = false) => {
    for (const hook of component.__H.__ as { __?: unknown; __N?: unknown }[])
      if (hook.__N !== undefined) { hook.__ = hook.__N; hook.__N = undefined }
    const node = { ...factory, __c: component }
    const prior = internal.__s
    internal.__s = !effects
    try {
      internal.__r?.(node)
      tree = view(factory.props)
    } finally {
      internal.__s = prior
    }
    return tree
  }
  render()
  const find = (match: (props: Record<string, unknown>) => boolean): Record<string, unknown>[] => {
    const found: Record<string, unknown>[] = []
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) { for (const item of value) walk(item); return }
      if (value === null || typeof value !== 'object') return
      const vnode = value as VNode<Record<string, unknown>>
      if (typeof vnode.type === 'function') {
        walk((vnode.type as unknown as (input: Record<string, unknown>) => unknown)(vnode.props))
        return
      }
      if (match(vnode.props ?? {})) found.push(vnode.props ?? {})
      walk(toChildArray(vnode.props?.children ?? []))
    }
    walk(tree)
    return found
  }
  const setSvgRef = (fake: unknown) => {
    const reference = (component.__H.__ as { __?: { current?: unknown } }[])
      .find((hook) => hook.__ !== null && typeof hook.__ === 'object' &&
        'current' in hook.__ && hook.__.current === null)
    if (!reference?.__) throw new Error('Missing canvas svg ref')
    reference.__.current = fake
  }
  const runEffects = () => {
    render(true)
    const pending = component.__H.__h.splice(0)
    for (const hook of pending as { __?: () => unknown }[])
      if (typeof hook.__ === 'function') hook.__()
  }
  return { component, find, text: () => renderedText(tree), setSvgRef, runEffects }
}

const fakeSvg = () => {
  const listeners: Record<string, (event: Record<string, unknown>) => void> = {}
  return {
    listeners,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 500, right: 1000, bottom: 500 }),
    addEventListener: (type: string, listener: (event: Record<string, unknown>) => void) => {
      listeners[type] = listener
    },
    removeEventListener: () => {},
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
  }
}

const parseBox = (viewBox: unknown) => {
  const [x, y, width, height] = String(viewBox).split(/\s+/u).map(Number)
  return { x: x!, y: y!, width: width!, height: height! }
}
const viewBoxOf = (mounted: MountedCanvas): string =>
  String(mounted.find((props) => typeof props.class === 'string' && props.class.startsWith('cv'))[0]?.viewBox ?? '')
const translateOf = (props: Record<string, unknown> | undefined): { x: number; y: number } => {
  const match = /translate\(([-\d.]+) ([-\d.]+)\)/u.exec(String(props?.transform ?? ''))
  return { x: Number(match?.[1] ?? 0), y: Number(match?.[2] ?? 0) }
}
const click = (props: Record<string, unknown>) => {
  ;(props.onClick as (event: Record<string, unknown>) => void)({ clientX: 10, clientY: 10 })
}
const pointer = (over: Record<string, unknown> = {}) => ({
  pointerType: 'mouse', button: 0, pointerId: 1, clientX: 0, clientY: 0,
  cancelable: true, target: null, preventDefault() {}, ...over,
})
const withElement = (run: () => void) => {
  const key = 'Element'
  const prior = Object.getOwnPropertyDescriptor(globalThis, key)
  Object.defineProperty(globalThis, key, { value: class {}, configurable: true, writable: true })
  try {
    run()
  } finally {
    if (prior) Object.defineProperty(globalThis, key, prior)
    else delete (globalThis as unknown as Record<string, unknown>)[key]
  }
}

test('workCanvas draws a role card for every project role', () => {
  const project = flowProject([])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const roles = find(view, (props) => props['data-role-key'] !== undefined)
  expect(roles.map((props) => props['data-role-key'])).toEqual([
    String(hostRole.key), String(pipelineRole.key), String(makerRole.key),
  ])
  expect(renderedText(view)).toContain('Host')
  expect(renderedText(view)).toContain('Pipeline')
  expect(renderedText(view)).toContain('Maker')
})

test('workCanvas draws each accepted direction relation line with its pill', () => {
  const project = flowProject([])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const lines = find(view, (props) =>
    typeof props.class === 'string' && props.class.startsWith('rel ') && props['data-ends'] !== undefined)
  expect(lines.map((props) => props['aria-label'])).toEqual([
    'Relation Hand to maker (Delegation): Host to Maker',
    'Relation Write review (Completion): Host to Pipeline',
    'Relation Make review (Completion): Maker to Pipeline',
  ])
  const labels = find(view, (props) =>
    typeof props.class === 'string' && props.class.includes('rel lab'))
  expect(labels.map((props) => renderedText(props.children))).toEqual(
    expect.arrayContaining(['Hand to maker', 'Write review', 'Make review']),
  )
})

test('workCanvas shows a role summary tooltip when a role is hovered', () => {
  const project = flowProject([])
  const mounted = mountCanvas({ ...propsFor(project), history: flowHistory() })
  const hostCard = mounted.find((props) => props['data-role-key'] === String(hostRole.key))[0]!
  ;(hostCard.onPointerEnter as (event: Record<string, unknown>) => void)({
    pointerType: 'mouse', clientX: 40, clientY: 40,
  })
  const tip = mounted.find((props) => props.class === 'wp-tip')[0]!
  expect(tip.hidden).toBe(false)
  const text = mounted.text()
  expect(text).toContain('Role · Host')
  expect(text).toContain('Turns words into work.')
  expect(text).toContain('The host opens a task.')
  expect(text).toContain('Idle')
  expect(text).not.toContain('PRIVATE ROLE INTRODUCTION')
  expect(text).not.toContain('PRIVATE ROLE DUTY')
})

test('workCanvas keeps only tasks under the selected ticket root', () => {
  const first = TaskKey.make('task:first')
  const second = TaskKey.make('task:second')
  const project = flowProject([
    flowLeaf({ key: String(first), name: 'First work', stage: 'Make', phase: workingPhase }),
    flowLeaf({ key: String(second), name: 'Second work', stage: 'Write', phase: workingPhase }),
  ])
  const history = flowHistory()
  const mounted = mountCanvas({
    project, history, events: [], ticketFilter: first, openTask: () => {}, openStack: () => {},
  })
  expect(mounted.find((props) => props['data-task-key'] === String(first))).toHaveLength(1)
  expect(mounted.find((props) => props['data-task-key'] === String(second))).toHaveLength(0)
  expect(mounted.find((props) => props['data-role-key'] !== undefined)).toHaveLength(3)
})

test('workCanvas draws an active task card with its title, ticket, state', () => {
  const key = TaskKey.make('task:working')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Make the report', stage: 'Make', phase: workingPhase }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const card = find(view, (props) => props['data-task-key'] === String(key))[0]!
  expect(String(card.class)).toContain('tcard')
  expect(String(card.class)).toContain('ph-Working')
  expect(String(card.class)).toContain('ontop')
  expect(String(card['aria-label'])).toBe('Make the report, Working')
  const text = renderedText(card.children)
  expect(text).toBe('Make the reportMake the reportWorking')
})

test('workCanvas colours the task ticket dot from its root key', () => {
  const key = TaskKey.make('task:coloured')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Colour the dot', stage: 'Make', phase: workingPhase }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const card = find(view, (props) => props['data-task-key'] === String(key))[0]!
  const dot = find(card.children, (props) => String(props.cx) === '16' && String(props.cy) === '36')[0]!
  expect(dot.fill).toBe(ticketColour(key))
})

test('workCanvas draws a busy bar on a working task card', () => {
  const key = TaskKey.make('task:busy-work')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Busy working', stage: 'Make', phase: workingPhase }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const card = find(view, (props) => props['data-task-key'] === String(key))[0]!
  expect(find(card.children, (props) => props.class === 'busybar')).toHaveLength(1)
})

test('workCanvas draws a busy bar on a reviewing task card', () => {
  const key = TaskKey.make('task:busy-review')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Busy reviewing', stage: 'Write', phase: reviewingPhase(assigned) }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const card = find(view, (props) => props['data-task-key'] === String(key))[0]!
  expect(String(card.class)).toContain('ph-Reviewing')
  expect(find(card.children, (props) => props.class === 'busybar')).toHaveLength(1)
})

test('workCanvas stacks a single waiting task on its role card', () => {
  const key = TaskKey.make('task:waiting')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Wait in place', stage: 'Make', phase: sentPhase }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const stack = find(view, (props) => props['data-stack-kind'] === 'waiting')[0]!
  expect(renderedText(stack.children)).toBe('1 waiting')
  expect(stack['aria-label']).toBe('1 waiting tasks')
  expect(find(view, (props) => props['data-task-key'] === String(key))).toHaveLength(0)
})

test('workCanvas places full queued cards along the line oldest nearest the target role', () => {
  const workRoles = [makerRole, checkerRole, verifierRole]
  const tasks = Array.from({ length: 5 }, (_, index) =>
    flowLeaf({
      key: `task:queued-${index}`, name: `Queued ${index}`, stage: 'Make',
      reviewer: checkerRole.key, phase: readyPhase(), changedIn: index + 1,
    }))
  const project = flowProject(tasks, workRoles)
  const history = flowHistory(workRoles)
  const view = renderCanvas({ project, history, events: [], ticketFilter: null, openTask: () => {}, openStack: () => {} })
  const cards = find(view, (props) => typeof props['data-task-key'] === 'string' &&
    String(props.class).includes('tcard'))
  expect(cards.map((props) => props['data-task-key'])).toEqual(['task:queued-0', 'task:queued-1'])
  const target = translateOf(find(view, (props) => props['data-role-key'] === String(checkerRole.key))[0])
  const distance = (props: Record<string, unknown>) => {
    const at = translateOf(props)
    return Math.hypot(at.x - target.x, at.y - target.y)
  }
  expect(distance(cards[0]!)).toBeLessThan(distance(cards[1]!))
})

test('workCanvas stacks queued overflow at the line start with its count', () => {
  const workRoles = [makerRole, checkerRole, verifierRole]
  const tasks = Array.from({ length: 5 }, (_, index) =>
    flowLeaf({
      key: `task:overflow-${index}`, name: `Overflow ${index}`, stage: 'Make',
      reviewer: checkerRole.key, phase: readyPhase(), changedIn: index + 1,
    }))
  const project = flowProject(tasks, workRoles)
  const history = flowHistory(workRoles)
  const view = renderCanvas({ project, history, events: [], ticketFilter: null, openTask: () => {}, openStack: () => {} })
  const stack = find(view, (props) => props['data-stack-kind'] === 'queued')[0]!
  expect(renderedText(stack.children)).toBe('+3 more queued')
  expect(stack['aria-label']).toBe('3 more tasks queued')
  const target = translateOf(find(view, (props) => props['data-role-key'] === String(checkerRole.key))[0])
  const stackDistance = Math.hypot(
    translateOf(stack).x - target.x, translateOf(stack).y - target.y)
  const lastCard = find(view, (props) => props['data-task-key'] === 'task:overflow-1')[0]!
  const cardDistance = Math.hypot(
    translateOf(lastCard).x - target.x, translateOf(lastCard).y - target.y)
  expect(stackDistance).toBeGreaterThan(cardDistance)
})

test('workCanvas lists queued stack titles on hover', () => {
  const workRoles = [makerRole, checkerRole, verifierRole]
  const tasks = Array.from({ length: 5 }, (_, index) =>
    flowLeaf({
      key: `task:hover-${index}`, name: `Hover ${index}`, stage: 'Make',
      reviewer: checkerRole.key, phase: readyPhase(), changedIn: index + 1,
    }))
  const project = flowProject(tasks, workRoles)
  const mounted = mountCanvas({
    project, history: flowHistory(workRoles), events: [], ticketFilter: null,
    openTask: () => {}, openStack: () => {},
  })
  const stack = mounted.find((props) => props['data-stack-kind'] === 'queued')[0]!
  ;(stack.onPointerEnter as (event: Record<string, unknown>) => void)({
    pointerType: 'mouse', clientX: 100, clientY: 100,
  })
  const tip = mounted.find((props) => props.class === 'wp-tip')[0]!
  expect(tip.hidden).toBe(false)
  const text = mounted.text()
  expect(text).toContain('3 queued')
  expect(text).toContain('Hover 2 · Hover 2')
  expect(text).toContain('Hover 3 · Hover 3')
  expect(text).toContain('Hover 4 · Hover 4')
})

test('workCanvas opens the stack modal with the queued task keys', () => {
  const workRoles = [makerRole, checkerRole, verifierRole]
  const tasks = Array.from({ length: 5 }, (_, index) =>
    flowLeaf({
      key: `task:open-${index}`, name: `Open ${index}`, stage: 'Make',
      reviewer: checkerRole.key, phase: readyPhase(), changedIn: index + 1,
    }))
  const project = flowProject(tasks, workRoles)
  const opened: (readonly Of<typeof TaskKey>[])[] = []
  const mounted = mountCanvas({
    project, history: flowHistory(workRoles), events: [], ticketFilter: null,
    openTask: () => {}, openStack: (keys) => { opened.push(keys) },
  })
  click(mounted.find((props) => props['data-stack-kind'] === 'queued')[0]!)
  expect(opened.map((keys) => keys.map(String))).toEqual([[
    'task:open-2', 'task:open-3', 'task:open-4',
  ]])
})

test('workCanvas fans several active tasks into a role stack', () => {
  const project = flowProject([
    flowLeaf({ key: 'task:first', name: 'First active', stage: 'Make', phase: workingPhase, changedIn: 1 }),
    flowLeaf({ key: 'task:second', name: 'Second active', stage: 'Make', phase: workingPhase, changedIn: 2 }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const stack = find(view, (props) => props['data-stack-kind'] === 'working')[0]!
  expect(renderedText(stack.children)).toBe('2 working')
  expect(stack['aria-label']).toBe('2 working tasks')
})

test('workCanvas opens the stack modal from an active role stack', () => {
  const project = flowProject([
    flowLeaf({ key: 'task:alpha', name: 'Alpha active', stage: 'Make', phase: workingPhase, changedIn: 1 }),
    flowLeaf({ key: 'task:beta', name: 'Beta active', stage: 'Make', phase: workingPhase, changedIn: 2 }),
  ])
  const opened: (readonly Of<typeof TaskKey>[])[] = []
  const mounted = mountCanvas({
    project, history: flowHistory(), events: [], ticketFilter: null,
    openTask: () => {}, openStack: (keys) => { opened.push(keys) },
  })
  click(mounted.find((props) => props['data-stack-kind'] === 'working')[0]!)
  expect(opened.map((keys) => keys.map(String))).toEqual([['task:alpha', 'task:beta']])
})

test('workCanvas opens the task view when a task card is clicked', () => {
  const key = TaskKey.make('task:click')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Clickable task', stage: 'Make', phase: workingPhase }),
  ])
  const opened: string[] = []
  const mounted = mountCanvas({
    project, history: flowHistory(), events: [], ticketFilter: null,
    openTask: (openedKey) => { opened.push(String(openedKey)) }, openStack: () => {},
  })
  click(mounted.find((props) => props['data-task-key'] === String(key))[0]!)
  expect(opened).toEqual([String(key)])
})

test('workCanvas marks a raised task card as a warning on its worker role', () => {
  const key = TaskKey.make('task:raised')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Raised work', stage: 'Make', phase: raisedWrong }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const card = find(view, (props) => props['data-task-key'] === String(key))[0]!
  const role = find(view, (props) => props['data-role-key'] === String(makerRole.key))[0]!
  expect(translateOf(card)).toEqual({
    x: translateOf(role).x + 10,
    y: translateOf(role).y + 40,
  })
  expect(String(card.class)).toContain('warn')
  const text = renderedText(card.children)
  expect(text).toContain('⚠ Raised')
  expect(text).toContain('Waits for you')
})

test('workCanvas shows the rechecking label on a rechecked task card', () => {
  const key = TaskKey.make('task:recheck')
  const criterion = { _tag: 'Direction', name: 'Flow', brief: 'A test direction.' }
  const basis = {
    _tag: 'Recheck', outcomes: [], doneIn: 1,
    direction: { number: 2, value: flowDirection },
    changed: [criterion], removed: [],
  }
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Recheck work', stage: 'Make', phase: reviewingPhase(assigned, basis) }),
  ])
  const view = renderCanvas({ ...propsFor(project), history: flowHistory() })
  const card = find(view, (props) => props['data-task-key'] === String(key))[0]!
  expect(renderedText(card.children)).toContain('Rechecking · Flow')
})

test('workCanvas changes the viewBox with the zoom controls', () => {
  const project = flowProject([])
  const mounted = mountCanvas({ ...propsFor(project), history: flowHistory() })
  const svg = fakeSvg()
  mounted.setSvgRef(svg)
  const initial = parseBox(viewBoxOf(mounted))
  const buttons = mounted.find((props) => props.class === 'zb')
  ;(buttons[0]!.onClick as () => void)()
  const zoomedIn = parseBox(viewBoxOf(mounted))
  expect(zoomedIn.width).toBeLessThan(initial.width)
  ;(buttons[1]!.onClick as () => void)()
  const zoomedOut = parseBox(viewBoxOf(mounted))
  expect(zoomedOut.width).toBeGreaterThan(zoomedIn.width)
  ;(buttons[2]!.onClick as () => void)()
  expect(viewBoxOf(mounted)).toBe(`${initial.x} ${initial.y} ${initial.width} ${initial.height}`)
})

test('workCanvas zooms the viewBox on wheel', () => {
  const project = flowProject([])
  const mounted = mountCanvas({ ...propsFor(project), history: flowHistory() })
  const svg = fakeSvg()
  mounted.setSvgRef(svg)
  mounted.runEffects()
  const before = parseBox(viewBoxOf(mounted))
  svg.listeners.wheel!({ preventDefault() {}, deltaY: 100, clientX: 500, clientY: 250 })
  const after = parseBox(viewBoxOf(mounted))
  expect(after.width).toBeGreaterThan(before.width)
})

test('workCanvas pans the viewBox on mouse drag', () => {
  const project = flowProject([])
  const mounted = mountCanvas({ ...propsFor(project), history: flowHistory() })
  const svg = fakeSvg()
  mounted.setSvgRef(svg)
  withElement(() => {
    const canvas = mounted.find((props) => typeof props.class === 'string' && props.class.startsWith('cv'))[0]!
    const before = parseBox(viewBoxOf(mounted))
    ;(canvas.onPointerDown as (event: Record<string, unknown>) => void)(pointer({
      pointerType: 'mouse', pointerId: 1, clientX: 100, clientY: 100,
    }))
    ;(canvas.onPointerMove as (event: Record<string, unknown>) => void)(pointer({
      pointerType: 'mouse', pointerId: 1, clientX: 150, clientY: 130,
    }))
    ;(canvas.onPointerUp as (event: Record<string, unknown>) => void)(pointer({
      pointerType: 'mouse', pointerId: 1, clientX: 150, clientY: 130,
    }))
    const after = parseBox(viewBoxOf(mounted))
    expect(after.x).toBeLessThan(before.x)
    expect(after.y).toBeLessThan(before.y)
  })
})

test('workCanvas zooms the viewBox with keyboard keys', () => {
  const project = flowProject([])
  const mounted = mountCanvas({ ...propsFor(project), history: flowHistory() })
  mounted.setSvgRef(fakeSvg())
  const wrap = mounted.find((props) => props.class === 'wrap zoom')[0]!
  const key = (value: string) =>
    (wrap.onKeyDown as (event: Record<string, unknown>) => void)({
      key: value, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {},
    })
  const canvas = mounted.find((props) => typeof props.class === 'string' && props.class.startsWith('cv'))[0]!
  expect(canvas.tabIndex).toBe(0)
  const before = parseBox(viewBoxOf(mounted))
  key('+')
  const zoomedIn = parseBox(viewBoxOf(mounted))
  expect(zoomedIn.width).toBeLessThan(before.width)
  key('-')
  const zoomedOut = parseBox(viewBoxOf(mounted))
  expect(zoomedOut.width).toBeGreaterThan(zoomedIn.width)
})

test('workCanvas pans the viewBox with keyboard arrows', () => {
  const project = flowProject([])
  const mounted = mountCanvas({ ...propsFor(project), history: flowHistory() })
  const wrap = mounted.find((props) => props.class === 'wrap zoom')[0]!
  const key = (value: string) =>
    (wrap.onKeyDown as (event: Record<string, unknown>) => void)({
      key: value, ctrlKey: false, metaKey: false, altKey: false, preventDefault() {},
    })
  const before = parseBox(viewBoxOf(mounted))
  key('ArrowRight')
  key('ArrowDown')
  const after = parseBox(viewBoxOf(mounted))
  expect(after.x).toBeGreaterThan(before.x)
  expect(after.y).toBeGreaterThan(before.y)
  key('ArrowLeft')
  key('ArrowUp')
  const back = parseBox(viewBoxOf(mounted))
  expect(back.x).toBeCloseTo(before.x, 3)
  expect(back.y).toBeCloseTo(before.y, 3)
})

test('workCanvas shows a task summary on the first touch tap then opens it on the second', () => {
  const key = TaskKey.make('task:touch')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Touch task', stage: 'Make', phase: workingPhase }),
  ])
  const opened: string[] = []
  const mounted = mountCanvas({
    project, history: flowHistory(), events: [], ticketFilter: null,
    openTask: (openedKey) => { opened.push(String(openedKey)) }, openStack: () => {},
  })
  const svg = fakeSvg()
  mounted.setSvgRef(svg)
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'Element')
  class FakeElement {
    constructor(readonly tipId: string) {}
    closest(selector: string) {
      return selector === '[data-tip]' ? { getAttribute: () => this.tipId } : null
    }
  }
  Object.defineProperty(globalThis, 'Element', { value: FakeElement, configurable: true, writable: true })
  try {
    const card = mounted.find((props) => props['data-task-key'] === String(key))[0]!
    const tipId = String(card['data-tip'])
    const target = new FakeElement(tipId)
    const tap = () => {
      const canvas = mounted.find((props) => typeof props.class === 'string' && props.class.startsWith('cv'))[0]!
      ;(canvas.onPointerDown as (event: Record<string, unknown>) => void)(pointer({
        pointerType: 'touch', pointerId: 1, clientX: 120, clientY: 120, target,
      }))
      ;(canvas.onPointerUp as (event: Record<string, unknown>) => void)(pointer({
        pointerType: 'touch', pointerId: 1, clientX: 120, clientY: 120, target,
      }))
    }
    tap()
    expect(mounted.find((props) => props.class === 'wp-tip')[0]!.hidden).toBe(false)
    expect(mounted.text()).toContain('Task · Working')
    expect(mounted.text()).toContain('Touch task')
    expect(opened).toEqual([])
    tap()
    expect(opened).toEqual([String(key)])
  } finally {
    if (prior) Object.defineProperty(globalThis, 'Element', prior)
    else delete (globalThis as unknown as Record<string, unknown>).Element
  }
})

test('workCanvas pans the viewBox with a touch drag', () => {
  const key = TaskKey.make('task:touch-drag')
  const project = flowProject([
    flowLeaf({ key: String(key), name: 'Drag task', stage: 'Make', phase: workingPhase }),
  ])
  const opened: string[] = []
  const mounted = mountCanvas({
    project, history: flowHistory(), events: [], ticketFilter: null,
    openTask: (openedKey) => { opened.push(String(openedKey)) }, openStack: () => {},
  })
  const svg = fakeSvg()
  mounted.setSvgRef(svg)
  withElement(() => {
    const before = parseBox(viewBoxOf(mounted))
    const canvas = mounted.find((props) => typeof props.class === 'string' && props.class.startsWith('cv'))[0]!
    ;(canvas.onPointerDown as (event: Record<string, unknown>) => void)(pointer({
      pointerType: 'touch', pointerId: 1, clientX: 100, clientY: 100,
    }))
    ;(canvas.onPointerMove as (event: Record<string, unknown>) => void)(pointer({
      pointerType: 'touch', pointerId: 1, clientX: 160, clientY: 140,
    }))
    ;(canvas.onPointerUp as (event: Record<string, unknown>) => void)(pointer({
      pointerType: 'touch', pointerId: 1, clientX: 160, clientY: 140,
    }))
    const after = parseBox(viewBoxOf(mounted))
    expect(after.x).toBeLessThan(before.x)
    expect(after.y).toBeLessThan(before.y)
    expect(opened).toEqual([])
  })
})
