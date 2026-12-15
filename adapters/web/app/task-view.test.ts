/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  Direction, Name, Project, Role, Staff, Task, TaskEvent, TaskKey, Timestamp,
  type Of, type ProposalValue,
} from '../../../core/schema/project.ts'
import {
  historyTimeWords, taskFixWords, taskHistory, taskParts, taskRaisedWaitsWords,
  taskRecheckWords, taskRoot, taskWhoWords,
} from './task-view.ts'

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
const laterDirection = Schema.decodeUnknownSync(Direction)({ ...direction, artifacts: [] })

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
const quote = {
  source: { _tag: 'None' },
  observed: {
    _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7',
  },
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
const briefRaised = raised({ _tag: 'Brief', why: 'The part is too big.' })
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
  roles: { host: hostRole, pipeline: pipelineRole, work: [workerRole] },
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

test('the ticket root is a task or its outermost parent', () => {
  const part = leaf(partKey, 'Part', sent)
  const root = parent(workerKey, 'Ticket', [partKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root, part])
  expect(taskRoot(project, part).key).toBe(workerKey)
  expect(taskRoot(project, root).key).toBe(workerKey)
})

test('who names the role and staff, or unassigned, and follows the reviewer in review', () => {
  const guidance = guidanceWith(workerStaff, reviewerStaff)
  const sentTask = leaf('task:sent', 'Work', sent)
  const raisedTask = leaf('task:raised', 'Raised work', budgetRaised)
  const waiting = leaf('task:waiting', 'Waiting', readyToReview)
  const reviewed = leaf('task:reviewing', 'Reviewing', reviewing)
  const project = projectOf([sentTask, raisedTask, waiting, reviewed])
  expect(taskWhoWords(project, sentTask, guidance)).toBe('Worker · Worker staff')
  expect(taskWhoWords(project, raisedTask, guidance)).toBe('Worker · Worker staff')
  expect(taskWhoWords(project, waiting, guidance)).toBe('Pipeline · Reviewer staff')
  expect(taskWhoWords(project, reviewed, guidance)).toBe('Pipeline · Reviewer staff')
  const unstaffed = projectOf([sentTask])
  expect(taskWhoWords(unstaffed, sentTask)).toBe('Worker · unassigned')
  expect(taskWhoWords(unstaffed, waiting)).toBe('Pipeline · unassigned')
})

test('a recheck names what changed, falling back to a removed artifact', () => {
  const criterion = { _tag: 'Direction', name: 'Name the report', brief: 'Name it.' }
  const rechecked = Schema.decodeUnknownSync(Task)({
    ...fields('task:rechecked', 'Rechecked'),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'ReadyToReview', result: attemptResult,
      basis: {
        _tag: 'Recheck', outcomes: [], doneIn: 1,
        direction: { number: 2, value: laterDirection },
        changed: [criterion], removed: [],
      },
    },
  })
  const artifactOnly = Schema.decodeUnknownSync(Task)({
    ...fields('task:artifact', 'Artifact recheck'),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'ReadyToReview', result: attemptResult,
      basis: {
        _tag: 'Recheck', outcomes: [], doneIn: 1,
        direction: { number: 2, value: laterDirection },
        changed: [], removed: [],
      },
    },
  })
  const plain = leaf('task:plain', 'Plain', sent)
  const project = projectOf([rechecked, artifactOnly, plain])
  expect(taskRecheckWords(project, rechecked)).toBe('Rechecking · Name the report')
  expect(taskRecheckWords(project, artifactOnly)).toBe('Rechecking · artifact Report')
  expect(taskRecheckWords(project, plain)).toBeUndefined()
})

test('a raised task names its problem, fix and who must act', () => {
  const assessed = Schema.decodeUnknownSync(Task)({
    ...fields('task:assessed', 'Raised work'),
    work: { _tag: 'Leaf' },
    phase: {
      _tag: 'Raised', attempt: { _tag: 'None' },
      cause: { _tag: 'Work', reason: 'Tries', evidence: [quote] },
      fix: { _tag: 'Unassessed' }, found: { _tag: 'None' },
      retained: { _tag: 'Retained', result: attemptResult, outcomes: [], feedback: { _tag: 'None' } },
    },
  })
  const budget = leaf('task:budget', 'Budget work', budgetRaised)
  const part = leaf(partKey, 'Part', briefRaised)
  const root = parent(workerKey, 'Ticket', [partKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const plain = leaf('task:plain-raised', 'Plain', sent)
  const project = projectOf([assessed, budget, root, part, plain])
  expect(taskFixWords(project, assessed)).toBe('The pipeline is assessing the raise.')
  expect(taskFixWords(project, budget)).toBeUndefined()
  expect(taskRaisedWaitsWords(project, budget)).toBe('Waits for you')
  expect(taskRaisedWaitsWords(project, part)).toBe('Waits for Worker')
  expect(taskRaisedWaitsWords(project, assessed)).toBe('Waits for Pipeline')
  expect(taskRaisedWaitsWords(project, plain)).toBeUndefined()
})

test('parts list the current partition in order with their state, then carried results', () => {
  const first = leaf(partKey, 'First part', sent)
  const secondKey = TaskKey.make('task:second')
  const second = leaf(secondKey, 'Second part', budgetRaised)
  const root = parent(workerKey, 'Ticket', [partKey, secondKey], {
    _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
  })
  const project = projectOf([root, first, second])
  expect(taskParts(project, root).map((part) => ({
    key: String(part.key), name: String(part.name), state: String(part.state), origin: part.origin,
  }))).toEqual([
    { key: 'task:part', name: 'First part', state: 'Sent', origin: 'Current' },
    { key: 'task:second', name: 'Second part', state: 'Raised', origin: 'Current' },
  ])
  expect(taskParts(project, first)).toEqual([])
})

test('parts also show a Done item carried from the basis run', () => {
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
    key: String(part.key), name: String(part.name), state: String(part.state), origin: part.origin,
  }))).toEqual([
    { key: 'task:carried', name: 'Carried item', state: 'Done', origin: 'Carried' },
  ])
})

test('history follows the task line chronologically and keeps the Done event time', () => {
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
  const rows = taskHistory(project, historyTask, events)
  expect(rows.map((row) => Number(row.number))).toEqual([1, 2, 3, 4, 5])
  expect(rows.map((row) => row.phase)).toEqual(['Sent', 'Working', 'ReadyToReview', 'Reviewing', 'Done'])
  expect(rows.map((row) => String(row.words))).toEqual([
    'Sent', 'Started', 'Reported for review', 'Review started', 'Done · passed review',
  ])
  const doneRow = rows.find((row) => row.phase === 'Done')
  expect(doneRow?.at).toEqual(Schema.decodeUnknownSync(Timestamp)('2026-12-15T10:20:00.000Z'))
  expect(historyTimeWords(doneRow!.at)).toMatch(/^\d{2}:\d{2}$/)
})
