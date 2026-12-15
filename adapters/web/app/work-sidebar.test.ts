/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import {
  Direction, EventNumber, Project, Role, StoredEvent, Task, TaskKey, taskMembership,
  type Of,
} from '../../../core/schema/project.ts'
import { TICKET_PALETTE, ticketColour } from './ticket-colour.ts'
import { DEFAULT_DISPLAY_PREFERENCES, type DisplayPreferencesControls } from './theme.ts'
import { finishedTasks, workSidebar } from './work-sidebar.ts'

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
const done = { _tag: 'Done', result: attemptResult, outcomes: [], accepted: { _tag: 'Reviewed' } }

const fields = (key: string, name: string, changedIn: number) => ({
  key, name,
  summary: { lead: `${name} is done.`, points: ['It leaves a clear result.'] },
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
  changedIn,
})

const doneLeaf = (key: string, name: string, changedIn: number): Task =>
  Schema.decodeUnknownSync(Task)({
    ...fields(key, name, changedIn),
    work: { _tag: 'Leaf' },
    phase: done,
  })

const splitParent = (
  key: string, name: string, partKeys: readonly string[], changedIn: number,
  previous: readonly string[] = [],
): Task =>
  Schema.decodeUnknownSync(Task)({
    ...fields(key, name, changedIn),
    work: {
      _tag: 'Parent',
      partition: {
        why: 'The parts are separate.',
        reviewFit: 'One review checks both.',
        parts: partKeys.map((task) => ({
          task, order: { _tag: 'Independent' }, why: 'It can run alone.',
        })),
      },
      previous,
      acceptedIn: 1,
    },
    phase: { _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } },
  })

const encodeTask = Schema.encodeSync(Task)
const projectOf = (tasks: readonly Task[]): Project =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
    openedIn: 1,
    proposals: [], sessions: [],
    tasks: tasks.map((task) => encodeTask(task)),
    questions: [], acts: [],
    phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
    changedIn: 200, read: 200,
  })

const doneEvent = (key: string, number: number, at: number): StoredEvent =>
  Schema.decodeUnknownSync(StoredEvent)({
    number,
    actor: { _tag: 'Human' },
    read: Math.max(0, number - 1),
    at: new Date(at).toISOString(),
    line: 'Task', key,
    from: 'Reviewing', move: 'next',
    input: { facts: { outcomes: [], findings: [] }, queuedIn: Math.max(1, number - 1) },
  })

const finishedFixture = (times: readonly number[]) => {
  const tasks: Task[] = []
  const events: StoredEvent[] = []
  const keys: Of<typeof TaskKey>[] = []
  times.forEach((time, index) => {
    const key = TaskKey.make(`task:finished-${index}`)
    const number = EventNumber.make(100 + index)
    keys.push(key)
    tasks.push(doneLeaf(String(key), `Finished ${index}`, Number(number)))
    events.push(doneEvent(String(key), Number(number), time))
  })
  return { project: projectOf(tasks), events, keys }
}

test('finished tasks are newest first by their Done event time', () => {
  const fixture = finishedFixture([4_000, 1_000, 3_000, 2_000])
  const rows = finishedTasks(fixture.project, fixture.events)
  expect(rows.map(({ key }) => String(key))).toEqual([
    'task:finished-0', 'task:finished-2', 'task:finished-3', 'task:finished-1',
  ])
})

test('finished tasks keep only the newest ten', () => {
  const times = Array.from({ length: 12 }, (_, index) => 1_700_000_000_000 + index * 60_000)
  const fixture = finishedFixture(times)
  const rows = finishedTasks(fixture.project, fixture.events)
  expect(rows).toHaveLength(10)
  expect(rows.map(({ key }) => key)).toEqual(fixture.keys.slice(2).reverse())
})

test('a finished task takes its finished time from the event named by changedIn', () => {
  const key = TaskKey.make('task:finished')
  const number = EventNumber.make(100)
  const task = doneLeaf(String(key), 'Finished', Number(number))
  const at = 1_700_123_456_789
  const events = [
    doneEvent('task:other', 101, at + 1),
    doneEvent(String(key), Number(number), at),
  ]
  const [row] = finishedTasks(projectOf([task]), events)
  expect(row?.finishedAt.epochMilliseconds).toBe(at)
})

test('a replaced Done part is left out of finished tasks', () => {
  const parent = TaskKey.make('task:parent')
  const first = TaskKey.make('task:first')
  const second = TaskKey.make('task:second')
  const firstTask = doneLeaf(String(first), 'First part', 101)
  const secondTask = doneLeaf(String(second), 'Second part', 102)
  const replacedParent = splitParent(String(parent), 'Parent', [String(second)], 100, [String(first)])
  const project = projectOf([replacedParent, firstTask, secondTask])
  expect(taskMembership(project, firstTask)).toBe('Replaced')
  const events = [
    doneEvent(String(first), 101, 1_000),
    doneEvent(String(second), 102, 2_000),
  ]
  expect(finishedTasks(project, events).map(({ key }) => key)).toEqual([second])
})

test('ticketColour is deterministic for a root task key', () => {
  const key = TaskKey.make('task:alpha')
  expect(ticketColour(key)).toBe('#0b8a6b')
  expect(ticketColour(key)).toBe(ticketColour(TaskKey.make('task:alpha')))
  expect(ticketColour(TaskKey.make('task:beta'))).toBe('#1240e0')
  for (const name of ['task:alpha', 'task:beta', 'task:sample', 'task:export-report']) {
    expect(TICKET_PALETTE).toContain(ticketColour(TaskKey.make(name)))
  }
})


const renderSidebar = (props: Parameters<typeof workSidebar>[0]): unknown => {
  const factory = workSidebar(props) as VNode<Record<string, unknown>>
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

const findNodes = (
  node: unknown, match: (props: Record<string, unknown>) => boolean,
): readonly Record<string, unknown>[] => {
  const found: Record<string, unknown>[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      return
    }
    const props = vnode.props ?? {}
    if (match(props)) found.push(props)
    walk(toChildArray(props.children ?? []))
  }
  walk(node)
  return found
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

const displayControls = (over: Partial<DisplayPreferencesControls> = {}): DisplayPreferencesControls => ({
  preferences: DEFAULT_DISPLAY_PREFERENCES,
  setTheme: () => {},
  setAnimation: () => {},
  setSound: () => {},
  setAlert: () => {},
  testSound: () => {},
  ...over,
})

test('a finished task row opens the task view', () => {
  const fixture = finishedFixture([2_000])
  const opened: string[] = []
  const view = renderSidebar({
    project: fixture.project, events: fixture.events,
    openTask: (key) => opened.push(String(key)),
    onClose: () => {},
    display: displayControls(),
  })
  const row = findNodes(view, (props) => props.class === 'dt')[0]!
  ;(row.onClick as () => void)()
  expect(opened).toEqual([String(fixture.keys[0])])
})

test('the finished list ends with Older work', () => {
  const fixture = finishedFixture([2_000])
  const view = renderSidebar({
    project: fixture.project, events: fixture.events,
    openTask: () => {}, onClose: () => {}, display: displayControls(),
  })
  expect(renderedText(view)).toContain('Older work: ask the host')
})

test('the sidebar scrim reports closing', () => {
  const fixture = finishedFixture([2_000])
  let closed = 0
  const view = renderSidebar({
    project: fixture.project, events: fixture.events,
    openTask: () => {}, onClose: () => { closed += 1 }, display: displayControls(),
  })
  const scrim = findNodes(view, (props) => props.class === 'scrim')[0]!
  ;(scrim.onClick as () => void)()
  expect(closed).toBe(1)
})

const controlsView = (
  display: DisplayPreferencesControls,
): unknown => {
  const fixture = finishedFixture([2_000])
  return renderSidebar({
    project: fixture.project, events: fixture.events,
    openTask: () => {}, onClose: () => {}, display,
  })
}

test('the theme radio reports its choice', () => {
  const calls: unknown[] = []
  const view = controlsView(displayControls({ setTheme: (value) => calls.push(value) }))
  const radio = findNodes(view, (props) => props.type === 'radio' && props.value === 'dark')[0]!
  ;(radio.onChange as () => void)()
  expect(calls).toEqual(['dark'])
})

test('the animation switch reports its value', () => {
  const calls: unknown[] = []
  const view = controlsView(displayControls({ setAnimation: (value) => calls.push(value) }))
  const animation = findNodes(view, (props) => props['aria-label'] === 'Animation')[0]!
  ;(animation.onChange as () => void)()
  expect(calls).toEqual(['off'])
})

test('the sound switch reports its value', () => {
  const calls: unknown[] = []
  const view = controlsView(displayControls({ setSound: (value) => calls.push(value) }))
  const sound = findNodes(view, (props) => props['aria-label'] === 'Sound on alerts')[0]!
  ;(sound.onChange as () => void)()
  expect(calls).toEqual(['on'])
})

test('an alert toggle reports its event and value', () => {
  const calls: unknown[] = []
  const view = controlsView(displayControls({ setAlert: (event, value) => calls.push([event, value]) }))
  const raise = findNodes(view, (props) => props['data-ev'] === 'raise')[0]!
  ;(raise.onChange as () => void)()
  expect(calls).toEqual([['raise', 'off']])
})

test('the test sound button plays the alert sound', () => {
  let played = 0
  const view = controlsView(displayControls({ testSound: () => { played += 1 } }))
  const button = findNodes(view, (props) => renderedText(props.children) === 'Play the alert sound')[0]!
  ;(button.onClick as () => void)()
  expect(played).toBe(1)
})

test('alert toggles are disabled while the master sound is off', () => {
  const fixture = finishedFixture([2_000])
  const view = renderSidebar({
    project: fixture.project, events: fixture.events,
    openTask: () => {}, onClose: () => {}, display: displayControls(),
  })
  const events = findNodes(view, (props) => typeof props['data-ev'] === 'string')
  expect(events).toHaveLength(4)
  expect(events.every((props) => props.disabled === true)).toBe(true)
  const fieldset = findNodes(view, (props) => props.class === 'evs')[0]!
  expect(fieldset.disabled).toBe(true)
})

test('a rechecked task leaves the finished list', () => {
  const key = TaskKey.make('task:rechecked')
  const task = Schema.decodeUnknownSync(Task)({
    ...fields(String(key), 'Rechecked work', 100),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'Reviewing', result: attemptResult, outcomes: [],
      basis: {
        _tag: 'Recheck', outcomes: [], doneIn: 1,
        direction: { number: 2, value: direction },
        changed: [], removed: [],
      },
      assignment: { _tag: 'Waiting', queuedIn: 101 },
    },
  })
  expect(finishedTasks(projectOf([task]), [doneEvent(String(key), 100, 2_000)])).toEqual([])
})
