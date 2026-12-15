/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { options, toChildArray, type VNode } from 'preact'
import { noHistory } from '../../../core/state/history.ts'
import {
  Direction, Name, Project, Role, Staff, Task, TaskEvent, TaskKey, Timestamp,
  type Of, type ProposalValue,
} from '../../../core/schema/project.ts'
import { taskHistory, taskParts, taskView, taskViewModal, taskWhoWords } from './task-view.ts'

const workerKey = TaskKey.make('task:worker')
const partKey = TaskKey.make('task:part')
const historyKey = TaskKey.make('task:history')

const role = (key: 'host' | 'pipeline' | 'worker', name: string) =>
  Schema.decodeUnknownSync(Role)({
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
  relations: [], standards: [],
  artifacts: [{ name: 'Report', brief: 'A written report.', access: 'Read', count: 'One' }],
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
  changedIn: 1,
})

const sent = { _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' } }
const raised = (cause: unknown) => ({
  _tag: 'Raised', attempt: { _tag: 'None' }, cause, fix: { _tag: 'Unassessed' },
  found: { _tag: 'None' }, retained: { _tag: 'NoResult' },
})
const budgetRaised = raised({ _tag: 'Budget', why: 'The run spent its budget.' })
const done = { _tag: 'Done', result: attemptResult, outcomes: [], accepted: { _tag: 'Reviewed' } }
const readyToReview = { _tag: 'ReadyToReview', result: attemptResult, basis: { _tag: 'None' } }
const reviewing = {
  _tag: 'Reviewing', result: attemptResult, outcomes: [], basis: { _tag: 'None' },
  assignment: { _tag: 'Waiting', queuedIn: 3 },
}

const leaf = (key: string, name: string, phase: unknown) =>
  Schema.decodeUnknownSync(Task)({ ...fields(key, name), work: { _tag: 'Leaf' }, phase })

const parent = (
  key: string, name: string, partKeys: readonly string[], phase: unknown,
  previous: readonly string[] = [],
) => Schema.decodeUnknownSync(Task)({
  ...fields(key, name),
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
  phase,
})

const encodeTask = Schema.encodeSync(Task)
const projectOf = (tasks: readonly Of<typeof Task>[]) => Schema.decodeUnknownSync(Project)({
  owner: { _tag: 'Human' },
  roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole], removed: [] },
  openedIn: 1,
  proposals: [], sessions: [], tasks: tasks.map((task) => encodeTask(task)), questions: [], acts: [],
  phase: { _tag: 'Started', approvedIn: 1, files: [], artifacts: [], startedIn: 1 },
  changedIn: 20, read: 20,
})

const staffMember = (key: string, name: string, roles: readonly string[]) =>
  Schema.decodeUnknownSync(Staff)({
    _tag: 'Staff', key, name, model: 'test-model', launch: 'agent',
    brief: { _tag: 'None' }, subagents: { _tag: 'None' }, roles,
    why: 'Checks the work.', subscription: 'subscription:local',
    checks: [{ _tag: 'Started' }],
  })
const workerStaff = staffMember('staff:worker', 'Worker staff', [workerRole.key])
const reviewerStaff = staffMember('staff:pipeline', 'Reviewer staff', [pipelineRole.key])
const guidanceWith = (...members: readonly Of<typeof Staff>[]): ReadonlyMap<Of<typeof Name>, ProposalValue> =>
  new Map([[Name.make('Staffing/staffing@1'), {
    _tag: 'Staffing',
    staff: new Map(members.map((member) => [member.key, member])),
    subscriptions: new Map(),
  }]])

test('who names a staffed role', () => {
  const guidance = guidanceWith(workerStaff, reviewerStaff)
  const sentTask = leaf('task:sent', 'Work', sent)
  const project = projectOf([sentTask])
  expect(taskWhoWords(project, sentTask, guidance)).toBe('Worker · Worker staff')
})

test('who keeps the worker role for a raised task', () => {
  const guidance = guidanceWith(workerStaff, reviewerStaff)
  const raisedTask = leaf('task:raised', 'Raised work', budgetRaised)
  const project = projectOf([raisedTask])
  expect(taskWhoWords(project, raisedTask, guidance)).toBe('Worker · Worker staff')
})

test('who follows the reviewer role while a task waits for review', () => {
  const guidance = guidanceWith(workerStaff, reviewerStaff)
  const waiting = leaf('task:waiting', 'Waiting', readyToReview)
  const project = projectOf([waiting])
  expect(taskWhoWords(project, waiting, guidance)).toBe('Pipeline · Reviewer staff')
})

test('who follows the reviewer role while a task is in review', () => {
  const guidance = guidanceWith(workerStaff, reviewerStaff)
  const reviewed = leaf('task:reviewing', 'Reviewing', reviewing)
  const project = projectOf([reviewed])
  expect(taskWhoWords(project, reviewed, guidance)).toBe('Pipeline · Reviewer staff')
})

test('who names a worker role with no staff as unassigned', () => {
  const sentTask = leaf('task:sent', 'Work', sent)
  const project = projectOf([sentTask])
  expect(taskWhoWords(project, sentTask)).toBe('Worker · unassigned')
})

test('who names a reviewer role with no staff as unassigned', () => {
  const waiting = leaf('task:waiting', 'Waiting', readyToReview)
  const project = projectOf([waiting])
  expect(taskWhoWords(project, waiting)).toBe('Pipeline · unassigned')
})

test('the current parts appear in partition order with their state', () => {
  const first = leaf(partKey, 'First part', sent)
  const secondKey = TaskKey.make('task:second')
  const second = leaf(secondKey, 'Second part', budgetRaised)
  const root = parent(workerKey, 'Ticket', [partKey, secondKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root, first, second])
  expect(taskParts(project, root).map((part) => ({
    key: String(part.key), name: String(part.name), state: String(part.state), membership: part.membership,
  }))).toEqual([
    { key: 'task:part', name: 'First part', state: 'Sent', membership: 'Current' },
    { key: 'task:second', name: 'Second part', state: 'Raised', membership: 'Current' },
  ])
})

test('a leaf has no parts', () => {
  const first = leaf(partKey, 'First part', sent)
  const project = projectOf([first])
  expect(taskParts(project, first)).toEqual([])
})

test('a current part whose task is missing shows Missing', () => {
  const missingKey = TaskKey.make('task:missing')
  const root = parent(workerKey, 'Ticket', [missingKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root])
  expect(taskParts(project, root).map((part) => ({
    key: String(part.key), state: String(part.state), membership: part.membership,
  }))).toEqual([
    { key: 'task:missing', state: 'Missing', membership: 'Current' },
  ])
})

test('a carried Done item appears as a replaced part', () => {
  const carriedKey = TaskKey.make('task:carried')
  const basisKey = TaskKey.make('task:basis')
  const currentKey = TaskKey.make('task:current')
  const carried = leaf(carriedKey, 'Carried item', done)
  const basis = Schema.decodeUnknownSync(Task)({
    ...fields(basisKey, 'Basis ticket'),
    work: {
      _tag: 'Parent',
      partition: {
        why: 'One item.', reviewFit: 'One review.',
        parts: [{ task: carriedKey, order: { _tag: 'Independent' }, why: 'It runs alone.' }],
      },
      previous: [], acceptedIn: 1,
    },
    phase: {
      _tag: 'Done',
      result: {
        _tag: 'CollectedResults', reportedIn: 2,
        results: [{ task: carriedKey, doneIn: 2 }],
        feedback: { _tag: 'None' }, retryLimit: 1,
      },
      outcomes: [], accepted: { _tag: 'Reviewed' },
    },
  })
  const current = Schema.decodeUnknownSync(Task)({
    ...fields(currentKey, 'Current ticket'),
    run: {
      _tag: 'Run', basis: { _tag: 'Previous', task: basisKey },
      budget: { tokens: { _tag: 'Limited', max: 10 }, minutes: { _tag: 'Unlimited' } },
      concurrency: 1,
    },
    work: {
      _tag: 'Parent',
      partition: { why: 'The rest is carried.', reviewFit: 'One review.', parts: [] },
      previous: [carriedKey], acceptedIn: 1,
    },
    phase: { _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } },
  })
  const project = projectOf([basis, carried, current])
  expect(taskParts(project, current).map((part) => ({
    key: String(part.key), name: String(part.name), state: String(part.state), membership: part.membership,
  }))).toEqual([
    { key: 'task:carried', name: 'Carried item', state: 'Done', membership: 'Replaced' },
  ])
})

const historyFixture = () => {
  const historyTask = leaf(historyKey, 'Check the report', done)
  const project = projectOf([historyTask])
  const event = (number: number, at: string, rest: Record<string, unknown>) =>
    Schema.decodeUnknownSync(TaskEvent)({
      number, actor: { _tag: 'Human' }, read: Math.max(0, number - 1), at,
      line: 'Task', key: historyKey, ...rest,
    })
  const openInput = {
    _tag: 'Brief',
    name: 'Check the report',
    summary: { lead: 'Check the report.', points: ['It names the result.'] },
    brief: 'Check the report.',
    stage: 'Make',
    reviewer: pipelineRole.key,
    direction: { kind: 'Direction', name: 'Delivery', number: 1 },
    labels: [], artifact: { _tag: 'None' }, run: { _tag: 'None' },
  }
  const events = [
    event(3, '2026-12-15T10:10:00.000Z', {
      from: 'Working', move: 'next',
      input: { attempt: 1, answer: 'Result', files: [], found: { _tag: 'None' }, state: { _tag: 'None' } },
    }),
    event(1, '2026-12-15T10:02:00.000Z', { from: null, move: 'open', input: openInput }),
    event(5, '2026-12-15T10:20:00.000Z', {
      from: 'Reviewing', move: 'next',
      input: { findings: { outcomes: [], notes: [] }, queuedIn: 3 },
    }),
    event(2, '2026-12-15T10:04:00.000Z', {
      from: 'Sent', move: 'next', input: { staffedIn: 2, where: 'Session' },
    }),
    event(4, '2026-12-15T10:12:00.000Z', { from: 'ReadyToReview', move: 'next', input: { outcomes: [] } }),
    Schema.decodeUnknownSync(TaskEvent)({
      number: 6, actor: { _tag: 'Human' }, read: 5, at: '2026-12-15T10:30:00.000Z',
      line: 'Task', key: TaskKey.make('task:other'), from: null, move: 'open', input: openInput,
    }),
  ]
  return { project, historyTask, events }
}

test('taskHistory lists only the task’s own events oldest first', () => {
  const { project, historyTask, events } = historyFixture()
  const rows = taskHistory(project, historyTask, events)
  expect(rows.map((row) => Number(row.number))).toEqual([1, 2, 3, 4, 5])
})

test('taskHistory records the phase each event led to', () => {
  const { project, historyTask, events } = historyFixture()
  const rows = taskHistory(project, historyTask, events)
  expect(rows.map((row) => row.phase)).toEqual(['Sent', 'Working', 'ReadyToReview', 'Reviewing', 'Done'])
})

test('taskHistory keeps the instant a Done event recorded', () => {
  const { project, historyTask, events } = historyFixture()
  const rows = taskHistory(project, historyTask, events)
  const doneRow = rows.find((row) => row.phase === 'Done')
  expect(doneRow?.at).toEqual(Schema.decodeUnknownSync(Timestamp)('2026-12-15T10:20:00.000Z'))
})

// ---- Task view rendering claims

const evidence = {
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: 'output', lines: { first: 1, last: 1 }, text: '7' },
}
const raisedWrong = {
  _tag: 'Raised' as const, attempt: { _tag: 'None' as const },
  cause: { _tag: 'Work' as const, reason: 'WrongTask' as const, evidence: [evidence] },
  fix: { _tag: 'Unassessed' as const }, found: { _tag: 'None' as const },
  retained: { _tag: 'NoResult' as const },
}
const withTask = (base: ReturnType<typeof leaf>, over: Partial<Record<string, unknown>> = {}) =>
  Schema.decodeUnknownSync(Task)({ ...encodeTask(base), ...over })
const renderTree = (node: unknown): unknown => {
  const internal = options as unknown as { __r?: (node: unknown) => void; __s?: boolean }
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (value === null || typeof value !== 'object') return value
    const vnode = value as VNode<Record<string, unknown>>
    if (typeof vnode.type === 'function') {
      const component = {
        props: vnode.props,
        __H: { __: [] as unknown[], __h: [] as unknown[] },
        __h: [] as unknown[],
        __v: { __m: [0, 0], __: null },
        setState: () => {},
      }
      const fake = { ...vnode, __c: component }
      const prior = internal.__s
      internal.__s = true
      try {
        internal.__r?.(fake)
        return walk((vnode.type as unknown as (props: Record<string, unknown>) => unknown)(vnode.props))
      } finally {
        internal.__s = prior
      }
    }
    return {
      ...vnode,
      props: { ...vnode.props, children: walk(toChildArray(vnode.props?.children ?? [])) },
    }
  }
  return walk(node)
}
const renderText = (node: unknown, skipStyle = true): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((item) => renderText(item, skipStyle)).join('')
  if (node === null || typeof node !== 'object') return ''
  const vnode = node as VNode<Record<string, unknown>>
  if (skipStyle && vnode.type === 'style') return ''
  return renderText(vnode.props?.children ?? '', skipStyle)
}
const renderFind = (
  node: unknown, match: (props: Record<string, unknown>) => boolean,
): Record<string, unknown>[] => {
  const found: Record<string, unknown>[] = []
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item); return }
    if (value === null || typeof value !== 'object') return
    const vnode = value as VNode<Record<string, unknown>>
    if (match(vnode.props ?? {})) found.push(vnode.props ?? {})
    walk(toChildArray(vnode.props?.children ?? []))
  }
  walk(node)
  return found
}
const viewOf = (
  task: Of<typeof Task>,
  project = projectOf([task]),
  events: readonly TaskEvent[] = [],
  openTask: (key: Of<typeof TaskKey>) => void = () => {},
) => renderTree(taskView({
  project,
  history: { ...noHistory, guidance: guidanceWith(workerStaff, reviewerStaff) },
  events,
  taskKey: task.key,
  openTask,
}))

test('taskView shows the current state beside who holds the task', () => {
  const waiting = leaf('task:waiting', 'Waiting work', readyToReview)
  const view = viewOf(waiting)
  expect(renderFind(view, (props) => String(props.class ?? '').startsWith('task-view-state'))
    .map((props) => renderText(props.children))).toEqual(['Ready to review'])
  expect(renderFind(view, (props) => props.class === 'task-view-who').map((props) => renderText(props.children)))
    .toEqual(['Pipeline · Reviewer staff'])
})

test('taskView warns on a raised task with its reason', () => {
  const raisedTask = leaf('task:raised', 'Raised work', raisedWrong)
  const view = viewOf(raisedTask)
  const warning = renderFind(view, (props) => props.class === 'task-view-warning')[0]
  expect(warning).toBeDefined()
  expect(renderText(warning!.children)).toContain('⚠ Raised · the task is the wrong task')
  expect(renderText(warning!.children)).toContain('Waits for you')
})

test('taskView marks a self-reviewed task ready for review on its own role', () => {
  const task = Schema.decodeUnknownSync(Task)({
    ...fields('task:self', 'Self review'),
    stage: 'Make',
    reviewer: workerRole.key,
    work: { _tag: 'Leaf' },
    phase: readyToReview,
  })
  const project = projectOf([task])
  const view = viewOf(task, project)
  expect(renderFind(view, (props) => String(props.class ?? '').startsWith('task-view-state'))
    .map((props) => renderText(props.children))).toEqual(['Ready to review'])
  expect(renderFind(view, (props) => props.class === 'task-view-who')
    .map((props) => renderText(props.children))).toEqual(['Worker · Worker staff'])
})

test('taskView shows the summary lead before its points', () => {
  const summaryTask = withTask(leaf('task:summary', 'Summary work', sent), {
    summary: { lead: 'Lead sentence.', points: ['First point.', 'Second point.'] },
  })
  const view = viewOf(summaryTask)
  expect(renderFind(view, (props) => props.class === 'summary-lead').map((props) => renderText(props.children)))
    .toEqual(['Lead sentence.'])
  expect(renderFind(view, (props) => props.class === 'summary-point').map((props) => renderText(props.children)))
    .toEqual(['First point.', 'Second point.'])
})

test('taskView opens a part from its parts list', () => {
  const first = leaf(partKey, 'First part', sent)
  const secondKey = TaskKey.make('task:second')
  const second = leaf(secondKey, 'Second part', sent)
  const root = parent(workerKey, 'Ticket', [partKey, secondKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const opened: string[] = []
  const project = projectOf([root, first, second])
  const view = viewOf(root, project, [], (key) => { opened.push(String(key)) })
  const links = renderFind(view, (props) => props.class === 'task-view-part-link')
  expect(links.map((props) => renderText(props.children))).toEqual(['First part', 'Second part'])
  ;(links[1]!.onClick as () => void)()
  expect(opened).toEqual([String(secondKey)])
})

test('taskView lists the task history rows', () => {
  const fixture = historyFixture()
  const view = viewOf(fixture.historyTask, fixture.project, fixture.events)
  const rows = renderFind(view, (props) => props.class === 'task-view-history')[0]!
  const text = renderText(rows.children)
  expect(text).toContain('10:02')
  expect(text).toContain('Sent')
  expect(text).toContain('Started')
  expect(text).toContain('Reported for review')
  expect(text).toContain('Done · passed review')
})

test('taskView omits role descriptions, task briefs, staff details, usage', () => {
  const privateDirection = Schema.decodeUnknownSync(Direction)({
    ...direction, brief: 'PRIVATE DIRECTION BRIEF',
  })
  const privateStaff = Schema.decodeUnknownSync(Staff)({
    ...workerStaff,
    model: 'PRIVATE MODEL',
    launch: 'PRIVATE LAUNCH',
    brief: { _tag: 'Present', text: 'PRIVATE CUSTOM INSTRUCTION' },
    why: 'PRIVATE WHY',
  })
  const privateResponsibility = {
    number: 1,
    value: {
      summary: { lead: 'Owner role lead.', points: ['Owner role point.'] },
      introduction: 'PRIVATE ROLE INTRODUCTION',
      duties: ['PRIVATE ROLE DUTY'],
    },
  }
  const privateTask = Schema.decodeUnknownSync(Task)({
    ...fields('task:private', 'Private work'),
    brief: 'PRIVATE TASK BRIEF',
    direction: { number: 1, value: privateDirection },
    summary: { lead: 'Owner lead.', points: ['Owner point.'] },
    responsibility: privateResponsibility,
    reviewerResponsibility: privateResponsibility,
    work: { _tag: 'Leaf' },
    phase: sent,
  })
  const privateProject = projectOf([privateTask])
  const history = { ...noHistory, guidance: guidanceWith(privateStaff, reviewerStaff) }
  const view = renderTree(taskView({
    project: privateProject, history, events: [], taskKey: privateTask.key, openTask: () => {},
  }))
  const text = renderText(view)
  for (const secret of [
    'PRIVATE DIRECTION BRIEF', 'PRIVATE TASK BRIEF', 'PRIVATE MODEL', 'PRIVATE LAUNCH',
    'PRIVATE CUSTOM INSTRUCTION', 'PRIVATE WHY', 'PRIVATE ROLE INTRODUCTION', 'PRIVATE ROLE DUTY',
  ]) expect(text).not.toContain(secret)
  expect(renderFind(view, (props) => props.class === 'rolebox' || props.class === 'kv')).toEqual([])
  expect(text).not.toContain('Usage')
  expect(text).not.toContain('Operations')
})

test('taskView labels a rechecked task', () => {
  const criterion = { _tag: 'Direction' as const, name: 'Delivery', brief: direction.brief }
  const rechecked = Schema.decodeUnknownSync(Task)({
    ...fields('task:recheck', 'Rechecked work'),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'Reviewing', result: attemptResult, outcomes: [],
      basis: {
        _tag: 'Recheck', outcomes: [], doneIn: 1,
        direction: { number: 2, value: direction },
        changed: [criterion], removed: [],
      },
      assignment: { _tag: 'Waiting', queuedIn: 3 },
    },
  })
  const view = viewOf(rechecked)
  const recheck = renderFind(view, (props) => props.class === 'task-view-recheck')[0]
  expect(renderText(recheck!.children)).toBe('Rechecking · Delivery')
})

test('taskViewModal shows the task name in its dialog heading', () => {
  const modalTask = leaf('task:modal', 'Modal task', sent)
  const view = renderTree(taskViewModal({
    project: projectOf([modalTask]),
    history: { ...noHistory, guidance: guidanceWith(workerStaff, reviewerStaff) },
    events: [],
    taskKey: modalTask.key,
    openTask: () => {},
    onClose: () => {},
  }))
  const dialog = renderFind(view, (props) => props.role === 'dialog')[0]!
  expect(dialog['aria-label']).toBe('Modal task')
  expect(renderText(dialog.children)).toContain('Modal task')
})
