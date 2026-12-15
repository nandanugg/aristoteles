/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  Direction, Name, Project, Role, Staff, Task, TaskEvent, TaskKey, Timestamp,
  type Of, type ProposalValue,
} from '../../../core/schema/project.ts'
import { taskHistory, taskParts, taskRoot, taskWhoWords } from './task-view.ts'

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

test('the ticket root of a part is its outermost parent', () => {
  const part = leaf(partKey, 'Part', sent)
  const root = parent(workerKey, 'Ticket', [partKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root, part])
  expect(taskRoot(project, part).key).toBe(workerKey)
})

test('the ticket root of a root task is itself', () => {
  const root = parent(workerKey, 'Ticket', [partKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root])
  expect(taskRoot(project, root).key).toBe(workerKey)
})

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
      input: { facts: { outcomes: [], findings: [] }, queuedIn: 3 },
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
