/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { DateTime, Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import {
  Address, Direction, Name, Project, ProjectName, Proposal, ProposalKey, ProposalValue, Role, Staff,
  StaffSessionKey, StoredEvent, Subscription, Task, TaskKey, rememberProjectGuidance,
  type Of, type Task as TaskRecord,
} from '../../../core/schema/project.ts'
import { noHistory } from '../../../core/state/history.ts'
import { openTicketChips, shellRoute, workShell } from './work-shell.ts'

const role = (key: string, name: string) => Schema.decodeUnknownSync(Role)({
  key: 'role:' + key, name, icon: `https://example.test/roles/${key}.svg`,
})
const hostRole = role('host', 'Host')
const pipelineRole = role('pipeline', 'Pipeline')
const workerRole = role('worker', 'Worker')

const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', source: { _tag: 'Local' }, name: 'Delivery',
  summary: { lead: 'Ship the change.', points: ['Keep it small.'] },
  brief: 'Ship the change well.',
  stages: [{ name: 'Make', role: workerRole.key, brief: 'Do the work.', where: { _tag: 'Project' } }],
  relations: [], standards: [], artifacts: [],
})
const responsibility = {
  number: 1,
  value: {
    summary: { lead: 'Do the work.', points: ['Leave a clear result.'] },
    introduction: 'Work carefully.',
    duties: ['Do the work.'],
  },
}
const attempt = {
  number: 1,
  actor: { _tag: 'Session', key: 'session:' + '1'.repeat(32) },
  where: 'Session',
  feedback: { _tag: 'None' },
  contract: { _tag: 'None' },
  retryLimit: 1,
  operations: [],
}
const attemptResult = {
  _tag: 'Attempt', answer: 'Result', files: [], reportedIn: 2,
  attempt, found: { _tag: 'None' }, state: { _tag: 'None' },
}
const fields = (key: string, name: string) => ({
  key, name,
  summary: { lead: `${name} is open.`, points: ['It leaves a clear result.'] },
  brief: 'A brief only staff read.',
  stage: 'Make',
  reviewer: pipelineRole.key,
  responsibility,
  direction: { number: 1, value: direction },
  reviewerResponsibility: responsibility,
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn: 1,
})
const sentLeaf = (key: string, name: string): TaskRecord =>
  Schema.decodeUnknownSync(Task)({
    ...fields(key, name),
    work: { _tag: 'Leaf' },
    phase: { _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' } },
  })
const doneLeaf = (key: string, name: string): TaskRecord =>
  Schema.decodeUnknownSync(Task)({
    ...fields(key, name),
    work: { _tag: 'Leaf' },
    phase: { _tag: 'Done', result: attemptResult, outcomes: [], accepted: { _tag: 'Reviewed' } },
  })

const encodeTask = Schema.encodeSync(Task)
const projectOf = (phase: unknown, tasks: readonly TaskRecord[] = []): Project =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
    openedIn: 1,
    proposals: [], sessions: [],
    tasks: tasks.map((task) => encodeTask(task)),
    questions: [], acts: [],
    phase,
    changedIn: 200, read: 200,
  })
const onboarding = { _tag: 'Onboarding' }
const started = { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 }

test('the shell route draws the projects page for the projects path or hash', () => {
  const project = projectOf(onboarding)
  expect(shellRoute(project, '/projects', '')).toBe('projects')
  expect(shellRoute(project, '/', '#projects')).toBe('projects')
})

test('the shell route draws onboarding for the onboarding phase or hash', () => {
  expect(shellRoute(projectOf(onboarding), '/', '')).toBe('onboarding')
  expect(shellRoute(projectOf(started), '/', '#onboarding')).toBe('onboarding')
})

test('the shell route draws the work view for a started project at the root', () => {
  expect(shellRoute(projectOf(started), '/', '')).toBe('work')
})

test('openTicketChips lists only current open root tasks by key and name', () => {
  const openKey = TaskKey.make('task:open')
  const open = sentLeaf(String(openKey), 'Open work')
  const finished = doneLeaf('task:done', 'Finished work')
  const chips = openTicketChips(projectOf(started, [open, finished]))
  expect(chips.map((chip) => [String(chip.key), String(chip.name)])).toEqual([
    [String(openKey), 'Open work'],
  ])
})


// ---- shell behaviour without a browser (hooks harness, stubbed browser globals) ----

const shellSubscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local', account: 'test', plan: 'fixed', usageWindow: 300,
  sessions: { _tag: 'Unlimited' }, estimate: { _tag: 'NoEstimate' },
})
const shellHostStaff = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:worker', name: 'Worker',
  roles: [hostRole.key, pipelineRole.key],
  subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: [hostRole.key, pipelineRole.key] },
  model: 'test-model', launch: 'agent', brief: { _tag: 'None' }, why: 'Leads the work',
  subscription: shellSubscription.key, checks: [{ _tag: 'Started' }, { _tag: 'Watched' }],
})
const shellThreadStaff = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:maker', name: 'Rani', roles: [workerRole.key],
  subagents: { _tag: 'Present', count: 1, model: 'maker-sub', roles: [workerRole.key] },
  model: 'maker-model', launch: 'agent', brief: { _tag: 'None' }, why: 'Makes the result',
  subscription: shellSubscription.key, checks: [{ _tag: 'Started' }],
})
const shellHostSessionKey = StaffSessionKey.make('session:' + '1'.repeat(32))
const shellThreadSessionKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const shellThreadAddress = {
  _tag: 'Thread', thread: Address.Thread.make('thread-live'), environment: Address.Environment.make('env-1'),
}
const shellGuidance = new Map<Of<typeof Name>, ProposalValue>([
  [Name.make('Staffing/staffing@1'), {
    _tag: 'Staffing',
    staff: new Map([[shellHostStaff.key, shellHostStaff], [shellThreadStaff.key, shellThreadStaff]]),
    subscriptions: new Map([[shellSubscription.key, shellSubscription]]),
  }],
  [Name.make('Direction/Delivery@1'), direction],
])
const shellHistory = { ...noHistory, guidance: shellGuidance, snapshot: shellGuidance }

const shellSession = (kind: 'host' | 'thread') => kind === 'host'
  ? {
      _tag: 'Live' as const, key: shellHostSessionKey, staff: shellHostStaff.key,
      staffedIn: 1, startedIn: 1, changedIn: 1, address: { _tag: 'Pane' as const, id: Address.Pane.make('%2') },
    }
  : {
      _tag: 'Live' as const, key: shellThreadSessionKey, staff: shellThreadStaff.key,
      staffedIn: 1, startedIn: 1, changedIn: 1, address: shellThreadAddress,
    }

const shellProject = (options: Readonly<{
  readonly proposals?: readonly Proposal[]
  readonly tasks?: readonly TaskRecord[]
  readonly sessions?: readonly unknown[]
}> = {}): Project => {
  const project = Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
    openedIn: 1,
    proposals: (options.proposals ?? []).map((proposal) => Schema.encodeSync(Proposal)(proposal)),
    sessions: options.sessions ?? [shellSession('host'), shellSession('thread')],
    tasks: (options.tasks ?? []).map((task) => Schema.encodeSync(Task)(task)),
    questions: [], acts: [],
    phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
    changedIn: 20, read: 20,
  })
  rememberProjectGuidance(project, shellGuidance)
  return project
}

const waitingProposal = (key: string, title: string, changedIn: number): Proposal =>
  Schema.decodeUnknownSync(Proposal)({
    key: ProposalKey.make(key),
    subject: {
      _tag: 'Onboarding',
      value: Schema.decodeUnknownSync(Direction)({ ...direction, name: title }),
    },
    questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount: 0,
    returnedAfterMajor: { _tag: 'None' },
    phase: { _tag: 'WaitingForOwner', queuedIn: changedIn, review: { _tag: 'None' } },
    changedIn,
  })

const raiseEvent = (key: string, number: number): StoredEvent =>
  Schema.decodeUnknownSync(StoredEvent)({
    number,
    actor: { _tag: 'Session', key: shellHostSessionKey },
    read: Math.max(0, number - 1),
    at: new Date(2026, 11, 16, 10, 0).toISOString(),
    line: 'Task', key: TaskKey.make(key),
    from: 'Working', move: 'raise',
    input: {
      attempt: 1, reason: 'WrongTask',
      evidence: [{ source: { _tag: 'None' }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' } }],
    },
  })

const shellProps = (over: Readonly<{
  readonly project?: Project
  readonly events?: readonly StoredEvent[]
}> = {}) => ({
  folder: 'folder',
  projectName: 'test',
  currentProject: ProjectName.make('test'),
  project: over.project ?? shellProject(),
  history: shellHistory,
  events: over.events ?? [],
  submit: async () => { throw new Error('not used') },
  markerFiles: async () => [],
  connection: { _tag: 'Live' as const, at: DateTime.makeUnsafe(Date.now()) },
})

type HostNode = Readonly<{ type: unknown; props: Record<string, unknown> }>
const hookOptions = options as unknown as {
  __r?: (node: unknown) => void
  diffed?: (node: unknown) => void
  __s?: boolean
  requestAnimationFrame?: (callback: () => void) => number
}

const expandShellNode = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(expandShellNode)
  if (node === null || typeof node !== 'object') return node
  const vnode = node as VNode<Record<string, unknown>>
  if (typeof vnode.type === 'function') {
    const component = { props: vnode.props, __h: [], __v: { __m: [0, 0], __: null }, setState: () => {} }
    const fake = { ...vnode, __c: component }
    const prior = hookOptions.__s
    hookOptions.__s = true
    try {
      hookOptions.__r?.(fake)
      const rendered = (vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props)
      return expandShellNode(rendered)
    } finally {
      hookOptions.__s = prior
      hookOptions.diffed?.(fake)
    }
  }
  const props = vnode.props ?? {}
  if (props.children === undefined) return vnode
  return { ...vnode, props: { ...props, children: expandShellNode(props.children) } }
}

const findShellNodes = (root: unknown, match: (node: HostNode) => boolean): HostNode[] => {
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

const shellText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(shellText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as VNode<Record<string, unknown>>
    return shellText(vnode.props?.children ?? '')
  }
  return ''
}

const startShellHarness = async (
  initialProps: ReturnType<typeof shellProps>,
  setup: Readonly<{
    readonly bodies?: Readonly<Record<string, unknown>>
    readonly storage?: Readonly<Record<string, string>>
  }> = {},
) => {
  const globals = globalThis as unknown as Record<string, unknown>
  const saved = {
    Audio: globals.Audio, location: globals.location, window: globals.window, fetch: globals.fetch,
    setInterval: globals.setInterval, clearInterval: globals.clearInterval,
    localStorage: globals.localStorage,
  }
  const plays: string[] = []
  const fetchCalls: string[] = []
  const bodies: Record<string, unknown> = { ...(setup.bodies ?? {}) }
  const timers: Array<(() => void) | null> = []
  class FakeAudio {
    readonly src: string
    constructor(src: string) { this.src = src }
    play() { plays.push(this.src); return Promise.resolve() }
  }
  globals.Audio = FakeAudio
  globals.location = { pathname: '/', hash: '', origin: 'http://localhost' }
  globals.window = { addEventListener: () => {}, removeEventListener: () => {} }
  globals.fetch = async (input: string | URL) => {
    const path = new URL(String(input)).pathname
    fetchCalls.push(path)
    const body = bodies[path] ?? {}
    return { ok: true, json: async () => body }
  }
  globals.setInterval = (callback: () => void) => {
    timers.push(callback)
    return timers.length
  }
  globals.clearInterval = (id: number) => {
    if (typeof id === 'number') timers[id - 1] = null
  }
  globals.localStorage = {
    getItem: (key: string) => setup.storage?.[key] ?? null,
    setItem: (key: string, value: string) => { if (setup.storage) Object.assign(setup.storage!, { [key]: value }) },
  }
  const priorRaf = hookOptions.requestAnimationFrame
  hookOptions.requestAnimationFrame = () => 0

  const factory = workShell(initialProps) as VNode<Record<string, unknown>>
  const view = factory.type as unknown as (props: Record<string, unknown>) => unknown
  const component = {
    props: factory.props,
    __h: [],
    __v: { __m: [0, 0], __: null },
    setState: () => {},
  }
  const node = { ...factory, __c: component }
  const cleanups = new Map<number, unknown>()
  let currentProps = initialProps
  let tree: unknown = null

  const flushEffects = () => {
    const hooks = (component as unknown as { __H?: { __: unknown[]; __h: unknown[] } }).__H
    if (!hooks) return
    const queued = hooks.__h
    hooks.__h = []
    for (const hook of queued) {
      const index = hooks.__.indexOf(hook)
      if (index < 0) continue
      const old = cleanups.get(index)
      if (typeof old === 'function') old()
      const callback = (hook as { __?: () => unknown }).__
      if (typeof callback === 'function') cleanups.set(index, callback())
    }
  }

  const render = (nextProps?: typeof initialProps) => {
    if (nextProps) currentProps = nextProps
    const hooks = (component as unknown as { __H?: { __h: unknown[] } }).__H
    if (hooks) hooks.__h = []
    const prior = hookOptions.__s
    hookOptions.__s = false
    try {
      hookOptions.__r?.(node)
      tree = view(currentProps as unknown as Record<string, unknown>)
    } finally {
      hookOptions.__s = prior
      hookOptions.diffed?.(node)
    }
    return tree
  }

  const settle = async () => {
    await Bun.sleep(4)
    render()
    flushEffects()
    await Bun.sleep(4)
  }

  const tickIntervals = async () => {
    for (const timer of timers) if (timer) timer()
    await settle()
  }

  const close = () => {
    for (const cleanup of cleanups.values()) if (typeof cleanup === 'function') cleanup()
    for (const [key, value] of Object.entries(saved)) globals[key] = value
    hookOptions.requestAnimationFrame = priorRaf
  }

  render()
  flushEffects()
  await Bun.sleep(6)
  render()
  flushEffects()
  await Bun.sleep(2)

  return {
    plays,
    fetchCalls,
    bodies,
    tree: () => tree,
    render,
    flushEffects,
    settle,
    tickIntervals,
    expanded: () => expandShellNode(tree),
    setBody: (path: string, body: unknown) => { bodies[path] = body },
    close,
  }
}

const usageBody = (windows: readonly unknown[]) => ({
  _tag: 'Reported',
  readAt: new Date(2026, 11, 16, 10, 0).toISOString(),
  windows,
})
const activeBody = (iso: string) => ({ staff: {
  'staff:worker': { _tag: 'Active', at: iso },
  'staff:maker': { _tag: 'Active', at: iso },
} })
const nowIso = new Date(2026, 11, 16, 10, 0).toISOString()
const baseBodies = {
  '/api/project/usage': { usage: {
    'staff:worker': { _tag: 'Unavailable' },
    'staff:maker': { _tag: 'Unavailable' },
  } },
  '/api/project/liveness': activeBody(nowIso),
  '/api/project/threads': { threads: {} },
}

test('the work shell fetches usage from /api/project/usage', async () => {
  const harness = await startShellHarness(shellProps(), {
    bodies: {
      ...baseBodies,
      '/api/project/usage': { usage: {
        'staff:worker': usageBody([{ usageWindow: 300, used: 0.41, resetsAt: new Date(2026, 11, 16, 13, 5).toISOString() }]),
        'staff:maker': { _tag: 'Unavailable' },
      } },
    },
  })
  try {
    expect(harness.fetchCalls).toContain('/api/project/usage')
    const tree = harness.expanded()
    const usageLines = findShellNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('um'))
    expect(usageLines.map((node) => shellText(node)).join(' ')).toContain('41% of 5-hour limit')
    const placeholders = findShellNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('nm'))
    expect(placeholders.map((node) => shellText(node))).toContain("Usage can't be read for this staff member.")
  } finally {
    harness.close()
  }
})

test('the work shell shows the thread name fetched from /api/project/threads', async () => {
  const key = String(shellThreadSessionKey)
  const harness = await startShellHarness(shellProps(), {
    bodies: {
      ...baseBodies,
      '/api/project/threads': { threads: {
        [key]: { name: 'Maker · First', href: 'https://t3.test/threads/first' },
      } },
    },
  })
  try {
    let tree = harness.expanded()
    let threadLine = findShellNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('t3'))[0]!
    expect(shellText(threadLine)).toContain('In T3 Code, thread Maker · First · Open in T3 Code')
    expect(findShellNodes(tree, (node) => node.props.href === 'https://t3.test/threads/first')).toHaveLength(1)
    harness.setBody('/api/project/threads', { threads: {
      [key]: { name: 'Maker · Updated', href: 'https://t3.test/threads/updated' },
    } })
    await harness.tickIntervals()
    tree = harness.expanded()
    threadLine = findShellNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('t3'))[0]!
    expect(shellText(threadLine)).toContain('In T3 Code, thread Maker · Updated · Open in T3 Code')
    expect(findShellNodes(tree, (node) => node.props.href === 'https://t3.test/threads/updated')).toHaveLength(1)
  } finally {
    harness.close()
  }
})

test('the work shell shows liveness warnings from the shared words', async () => {
  const quietSince = new Date(2026, 11, 15, 9, 5)
  const goneSince = new Date(2026, 11, 15, 9, 7)
  const hhmm = (date: Date) =>
    `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
  const harness = await startShellHarness(shellProps(), {
    bodies: {
      ...baseBodies,
      '/api/project/liveness': { staff: {
        'staff:worker': { _tag: 'Quiet', since: quietSince.toISOString() },
        'staff:maker': { _tag: 'Gone', since: goneSince.toISOString() },
      } },
    },
  })
  try {
    const tree = harness.expanded()
    const cards = findShellNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('sr2'))
    const worker = cards.find((card) => card.props['data-staff'] === 'staff:worker')!
    const maker = cards.find((card) => card.props['data-staff'] === 'staff:maker')!
    expect(String(worker.props.class)).toContain('warn')
    expect(shellText(findShellNodes(worker.props.children, (node) => node.props.class === 'sw2')[0]!))
      .toBe(`⚠ Quiet since ${hhmm(quietSince)} · check that staff`)
    expect(String(maker.props.class)).toContain('warn')
    expect(shellText(findShellNodes(maker.props.children, (node) => node.props.class === 'sw2')[0]!))
      .toBe(`⚠ Stops answering since ${hhmm(goneSince)} · check the pane or thread`)
  } finally {
    harness.close()
  }
})

test('the work shell opens the terminal dialog from the Watch control', async () => {
  const harness = await startShellHarness(shellProps(), { bodies: baseBodies })
  try {
    const tree = harness.expanded()
    const watch = findShellNodes(tree, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('linkbtn') &&
      shellText(node) === 'Watch')[0]!
    ;(watch.props.onClick as () => void)()
    harness.render()
    const after = harness.expanded()
    const dialog = findShellNodes(after, (node) => node.props.role === 'dialog')[0]!
    expect(dialog.props['aria-label']).toBe('Terminal · Worker')
    expect(findShellNodes(dialog.props.children, (node) =>
      ['form', 'input', 'select', 'textarea'].includes(String(node.type)))).toHaveLength(0)
    const bar = findShellNodes(dialog.props.children, (node) =>
      typeof node.props.class === 'string' && node.props.class.split(/\s+/u).includes('term-bar'))[0]!
    expect(shellText(bar)).toContain('Worker · pane %2')
  } finally {
    harness.close()
  }
})

test('the first work shell render stays silent with existing alerts', async () => {
  const project = shellProject({
    tasks: [doneLeaf('task:ticket-baseline', 'Finished ticket')],
    proposals: [waitingProposal('proposal:baseline-wait', 'Baseline direction', 2)],
  })
  const events = [raiseEvent('task:baseline-raise', 4)]
  const harness = await startShellHarness(shellProps({ project, events }), {
    storage: { 'aristoteles.sound': 'on' },
    bodies: {
      ...baseBodies,
      '/api/project/liveness': { staff: {
        'staff:worker': { _tag: 'Gone', since: nowIso },
        'staff:maker': { _tag: 'Active', at: nowIso },
      } },
    },
  })
  try {
    expect(harness.plays).toHaveLength(0)
    harness.render()
    harness.flushEffects()
    expect(harness.plays).toHaveLength(0)
  } finally {
    harness.close()
  }
})

test('a new raise event rings the alert chime once', async () => {
  const harness = await startShellHarness(shellProps(), {
    bodies: baseBodies, storage: { 'aristoteles.sound': 'on' },
  })
  try {
    expect(harness.plays).toHaveLength(0)
    const next = shellProps({ events: [raiseEvent('task:new-raise', 2)] })
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(1)
    expect(harness.plays[0]).toContain('/chime.wav')
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(1)
  } finally {
    harness.close()
  }
})

test('a new finished ticket rings the alert chime once', async () => {
  const harness = await startShellHarness(shellProps(), {
    bodies: baseBodies, storage: { 'aristoteles.sound': 'on' },
  })
  try {
    expect(harness.plays).toHaveLength(0)
    const next = shellProps({
      project: shellProject({ tasks: [doneLeaf('task:ticket-new', 'Finished ticket')] }),
    })
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(1)
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(1)
  } finally {
    harness.close()
  }
})

test('a new owner wait rings the alert chime once', async () => {
  const harness = await startShellHarness(shellProps(), {
    bodies: baseBodies, storage: { 'aristoteles.sound': 'on' },
  })
  try {
    expect(harness.plays).toHaveLength(0)
    const next = shellProps({
      project: shellProject({ proposals: [waitingProposal('proposal:new-wait', 'New direction', 2)] }),
    })
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(1)
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(1)
  } finally {
    harness.close()
  }
})

test('a staff member stops answering rings the alert chime once', async () => {
  const harness = await startShellHarness(shellProps(), {
    bodies: baseBodies, storage: { 'aristoteles.sound': 'on' },
  })
  try {
    expect(harness.plays).toHaveLength(0)
    harness.setBody('/api/project/liveness', { staff: {
      'staff:worker': { _tag: 'Gone', since: nowIso },
      'staff:maker': { _tag: 'Active', at: nowIso },
    } })
    await harness.tickIntervals()
    expect(harness.plays).toHaveLength(1)
    await harness.tickIntervals()
    expect(harness.plays).toHaveLength(1)
  } finally {
    harness.close()
  }
})

test('a new raise event stays silent when its alert toggle is off', async () => {
  const harness = await startShellHarness(shellProps(), {
    bodies: baseBodies,
    storage: { 'aristoteles.sound': 'on', 'aristoteles.alerts': JSON.stringify({ raise: 'off' }) },
  })
  try {
    expect(harness.plays).toHaveLength(0)
    const next = shellProps({ events: [raiseEvent('task:silent-raise', 2)] })
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(0)
  } finally {
    harness.close()
  }
})

test('a new raise event stays silent when sound on alerts is off', async () => {
  const harness = await startShellHarness(shellProps(), { bodies: baseBodies })
  try {
    expect(harness.plays).toHaveLength(0)
    const next = shellProps({ events: [raiseEvent('task:muted-raise', 2)] })
    harness.render(next)
    harness.flushEffects()
    expect(harness.plays).toHaveLength(0)
  } finally {
    harness.close()
  }
})
