import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  Direction, Project, Role, TaskKey,
  type Of, type RoleKey,
} from '../../schema/project.ts'
import { role as openingRole } from '../../../src/store/project.probe.ts'
import {
  raisedPhase, recheckingLabel, workPlacement,
  type WorkLine, type WorkPlacement,
} from './work-layout.ts'

const asRole = (name: 'host' | 'pipeline' | 'maker'): Role => {
  const opening = openingRole(name)
  return Schema.decodeUnknownSync(Role)({ key: opening.key, name: opening.name, icon: opening.icon })
}
const hostRole = asRole('host')
const pipelineRole = asRole('pipeline')
const makerRole = asRole('maker')

const SESSION = 'session:' + '1'.repeat(32)
const responsibility = {
  number: 1,
  value: {
    summary: { lead: 'Do the work.', points: ['Do the work.'] },
    introduction: 'Do the work.',
    duties: ['Do the work.'],
  },
}

const flow = (
  name: string,
  stages: readonly { readonly name: string; readonly role: Of<typeof RoleKey> }[],
  relations: readonly {
    readonly name: string
    readonly from: string
    readonly to: string
    readonly kind?: 'Delegation' | 'Completion'
  }[] = [],
): Direction => Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  name,
  summary: { lead: 'A test direction.', points: ['A test direction.'] },
  brief: 'A test direction.',
  source: { _tag: 'Local' },
  labels: [],
  artifacts: [],
  stages: stages.map(({ name: stage, role }) => ({
    name: stage, role, brief: 'Do the stage.', where: { _tag: 'Project' },
  })),
  relations: relations.map(({ name: relation, from, to, kind = 'Completion' }) => ({
    name: relation, from, to, kind,
    summary: { lead: 'A test relation.', points: ['A test relation.'] },
    handsOver: 'Hand the result over.', expectsBack: 'Return the result.',
  })),
  standards: [],
})

const attempt = {
  number: 1,
  actor: { _tag: 'Session', key: SESSION },
  where: 'Session',
  feedback: { _tag: 'None' },
  contract: { _tag: 'None' },
  retryLimit: 1,
  operations: [],
}
const attemptResult = {
  _tag: 'Attempt',
  answer: 'Done.',
  files: [],
  reportedIn: 1,
  attempt,
  found: { _tag: 'None' },
  state: { _tag: 'None' },
}
const collectedResult = (parts: readonly { readonly task: string; readonly doneIn: number }[]) => ({
  _tag: 'CollectedResults',
  reportedIn: 1,
  results: parts.map(({ task, doneIn }) => ({ task, doneIn })),
  feedback: { _tag: 'None' },
  retryLimit: 1,
})
const sentPhase = {
  _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}
const workingPhase = {
  _tag: 'Working', attempt, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}
const readyPhase = (basis: unknown = { _tag: 'None' }) => ({
  _tag: 'ReadyToReview', result: attemptResult, basis,
})
const reviewingWaiting = (queuedIn: number, basis: unknown = { _tag: 'None' }) => ({
  _tag: 'Reviewing',
  result: attemptResult,
  outcomes: [],
  basis,
  assignment: { _tag: 'Waiting', queuedIn },
})
const reviewingAssigned = (queuedIn: number) => ({
  _tag: 'Reviewing',
  result: attemptResult,
  outcomes: [],
  basis: { _tag: 'None' },
  assignment: { _tag: 'Assigned', actor: { _tag: 'Session', key: SESSION }, queuedIn },
})
const raisedTaskPhase = (cause: unknown = { _tag: 'Budget', why: 'Out of budget.' }) => ({
  _tag: 'Raised',
  attempt: { _tag: 'None' },
  cause,
  fix: { _tag: 'Unassessed' },
  found: { _tag: 'None' },
  retained: { _tag: 'NoResult' },
})
const requestedAttempt = {
  _tag: 'Requested',
  why: 'Stop.',
  reason: { _tag: 'Drop' },
  work: { _tag: 'Attempt', attempt: 1, session: SESSION, operations: [] },
}
const requestedReview = {
  _tag: 'Requested',
  why: 'Stop.',
  reason: { _tag: 'Drop' },
  work: {
    _tag: 'Review',
    assignment: { _tag: 'Assigned', actor: { _tag: 'Session', key: SESSION }, queuedIn: 1 },
  },
}
const donePhase = {
  _tag: 'Done', result: attemptResult, outcomes: [], accepted: { _tag: 'Reviewed' }, doneIn: 1,
}
const droppedPhase = {
  _tag: 'Dropped',
  why: 'Dropped.',
  observed: { _tag: 'None' },
  found: { _tag: 'None' },
  lastAttempt: { _tag: 'None' },
}
const splitPhase = {
  _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}
const parentReadyPhase = (parts: readonly { readonly task: string; readonly doneIn: number }[]) => ({
  _tag: 'ReadyToReview', result: collectedResult(parts), basis: { _tag: 'None' },
})
const parentReviewingAssigned = (parts: readonly { readonly task: string; readonly doneIn: number }[]) => ({
  _tag: 'Reviewing',
  result: collectedResult(parts),
  outcomes: [],
  basis: { _tag: 'None' },
  assignment: { _tag: 'Assigned', actor: { _tag: 'Session', key: SESSION }, queuedIn: 1 },
})

type TaskSpec = Readonly<{
  readonly key: string
  readonly stage: string
  readonly reviewer: Of<typeof RoleKey>
  readonly direction: Direction
  readonly phase: unknown
  readonly changedIn?: number
}>

const leaf = ({ key, stage, reviewer, direction, phase, changedIn = 1 }: TaskSpec) => ({
  key,
  name: key,
  summary: { lead: key + ' summary.', points: [key + ' point.'] },
  brief: key + ' brief.',
  stage,
  reviewer,
  responsibility,
  reviewerResponsibility: responsibility,
  direction: { number: 1, value: direction },
  labels: [],
  artifact: { _tag: 'None' },
  run: { _tag: 'None' },
  questions: [],
  retryCount: 0,
  automaticRetry: { _tag: 'Available' },
  changedIn,
  work: { _tag: 'Leaf' },
  phase,
})

const parent = (
  spec: TaskSpec,
  parts: readonly string[],
  previous: readonly string[] = [],
) => ({
  ...leaf(spec),
  work: {
    _tag: 'Parent',
    partition: {
      why: 'Split into parts.',
      reviewFit: 'Review the whole.',
      parts: parts.map((task) => ({ task, order: { _tag: 'Parallel' }, why: 'One part.' })),
    },
    previous,
    acceptedIn: 1,
  },
})

const projectOf = (tasks: readonly unknown[]): Project =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [makerRole] },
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

const taskKey = (key: string) => TaskKey.make(key)

const placedKeys = (placement: WorkPlacement): readonly string[] => [
  ...placement.roles.flatMap(({ active, stacked }) =>
    [...active, ...stacked].map((task) => String(task.key))),
  ...placement.lineQueues.flatMap(({ tasks }) => tasks.map((task) => String(task.key))),
]

const placedAt = (placement: WorkPlacement, key: string) => {
  const wanted = taskKey(key)
  for (const role of placement.roles) {
    if (role.active.some((task) => task.key === wanted))
      return { role: role.role.key, where: 'active' as const }
    if (role.stacked.some((task) => task.key === wanted))
      return { role: role.role.key, where: 'stacked' as const }
  }
  for (const queue of placement.lineQueues)
    if (queue.tasks.some((task) => task.key === wanted))
      return { role: queue.line.toRole, where: 'line' as const, line: queue.line }
  return undefined
}

const roleAt = (placement: WorkPlacement, role: Of<typeof RoleKey>) =>
  placement.roles.find((entry) => entry.role.key === role)!

const plainLine = (line: WorkLine) => ({
  direction: String(line.direction),
  relation: String(line.relation),
  kind: line.kind,
  from: String(line.from),
  to: String(line.to),
  fromRole: String(line.fromRole),
  toRole: String(line.toRole),
})

test('every project role appears once even when idle', () => {
  const placement = workPlacement(projectOf([]))
  expect(placement.roles.map(({ role }) => role.key))
    .toEqual([hostRole.key, pipelineRole.key, makerRole.key])
  expect(placement.roles.every(({ active, stacked }) => active.length === 0 && stacked.length === 0)).toBe(true)
  expect(placement.lineQueues).toEqual([])
})

test('a Done task is not placed', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:done', stage: 'Do', reviewer: pipelineRole.key, direction, phase: donePhase }),
  ]))
  expect(placedKeys(placement)).toEqual([])
})

test('a Dropped task is not placed', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:dropped', stage: 'Do', reviewer: pipelineRole.key, direction, phase: droppedPhase }),
  ]))
  expect(placedKeys(placement)).toEqual([])
})

test('a replaced task is not placed', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:new'], ['task:old']),
    leaf({ key: 'task:old', stage: 'Do', reviewer: pipelineRole.key, direction, phase: workingPhase }),
    leaf({ key: 'task:new', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  expect(placedKeys(placement)).toEqual(['task:new'])
})

test('a split parent is hidden while its parts show', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:working', 'task:sent']),
    leaf({ key: 'task:working', stage: 'Do', reviewer: pipelineRole.key, direction, phase: workingPhase }),
    leaf({ key: 'task:sent', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  expect(placedAt(placement, 'task:parent')).toBeUndefined()
  expect(placedAt(placement, 'task:working')).toEqual({ role: makerRole.key, where: 'active' })
  expect(placedAt(placement, 'task:sent')).toMatchObject({ role: makerRole.key, where: 'line' })
})

test('a raised split parent is shown as raised', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const project = projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: raisedTaskPhase() },
      ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ])
  const placement = workPlacement(project)
  const parentTask = project.tasks.get(taskKey('task:parent'))!
  expect(raisedPhase(parentTask)).toMatchObject({ _tag: 'Raised' })
  expect(placedAt(placement, 'task:parent')).toEqual({ role: hostRole.key, where: 'active' })
})

test('a rechecked split parent stays hidden while its parts recheck', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [{ name: 'checked', from: 'Do', to: 'Check', kind: 'Completion' }])
  const basis = {
    _tag: 'Recheck',
    outcomes: [],
    doneIn: 1,
    direction: { number: 1, value: direction },
    changed: [{ _tag: 'Direction', name: direction.name, brief: direction.brief }],
    removed: [],
  }
  const project = projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: readyPhase(basis) }),
  ])
  const placement = workPlacement(project)
  expect(placedAt(placement, 'task:parent')).toBeUndefined()
  expect(placedAt(placement, 'task:part')).toMatchObject({ role: pipelineRole.key, where: 'line' })
  expect(String(recheckingLabel(project.tasks.get(taskKey('task:part'))!)!))
    .toBe('Rechecking · ' + String(direction.name))
})

test('a parent waiting to join queues at its reviewer', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [{ name: 'lead review', from: 'Lead', to: 'Check', kind: 'Completion' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction,
      phase: parentReadyPhase([{ task: 'task:part', doneIn: 1 }]) }, ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction, phase: donePhase }),
  ]))
  expect(placedAt(placement, 'task:parent')).toMatchObject({ role: pipelineRole.key, where: 'line' })
  expect(placedAt(placement, 'task:part')).toBeUndefined()
})

test('a parent under review stays active on its reviewer role card', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction,
      phase: parentReviewingAssigned([{ task: 'task:part', doneIn: 1 }]) }, ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction, phase: donePhase }),
  ]))
  expect(placedAt(placement, 'task:parent')).toEqual({ role: pipelineRole.key, where: 'active' })
  expect(placedAt(placement, 'task:part')).toBeUndefined()
})

test('Working sits on the worker role card', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:work', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: workingPhase }),
  ]))
  expect(placedAt(placement, 'task:work')).toEqual({ role: makerRole.key, where: 'active' })
})

test('an assigned review sits on the reviewer role card', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:review', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: reviewingAssigned(1) }),
  ]))
  expect(placedAt(placement, 'task:review')).toEqual({ role: pipelineRole.key, where: 'active' })
})

test('a raised task stays on its worker role card', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:raised', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: raisedTaskPhase() }),
  ]))
  expect(placedAt(placement, 'task:raised')).toEqual({ role: makerRole.key, where: 'active' })
})

test('a Requested attempt stays active on its worker role', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:stop', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: requestedAttempt }),
  ]))
  expect(placedAt(placement, 'task:stop')).toEqual({ role: makerRole.key, where: 'active' })
})

test('a Requested review stays active on its reviewer role', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:stop', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: requestedReview }),
  ]))
  expect(placedAt(placement, 'task:stop')).toEqual({ role: pipelineRole.key, where: 'active' })
})

test('a sent root task stacks on its worker role card', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:root', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  expect(placedAt(placement, 'task:root')).toEqual({ role: makerRole.key, where: 'stacked' })
  expect(placement.lineQueues).toEqual([])
})

test('a part being sent queues on the unique relation from its sender stage', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  expect(placedAt(placement, 'task:parent')).toBeUndefined()
  expect(placedAt(placement, 'task:part')).toMatchObject({ role: makerRole.key, where: 'line' })
  expect(placement.lineQueues).toHaveLength(1)
  expect(plainLine(placement.lineQueues[0]!.line)).toEqual({
    direction: String(direction.name),
    relation: 'send work',
    kind: 'Delegation',
    from: 'Lead',
    to: 'Do',
    fromRole: String(hostRole.key),
    toRole: String(makerRole.key),
  })
  expect(placement.lineQueues[0]!.tasks.map((task) => task.key)).toEqual([taskKey('task:part')])
})

test('a part being sent with no matching relation stacks on its worker role card', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [{ name: 'other', from: 'Lead', to: 'Check', kind: 'Completion' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  expect(placedAt(placement, 'task:part')).toEqual({ role: makerRole.key, where: 'stacked' })
  expect(placement.lineQueues).toEqual([])
})

test('a part being sent with multiple matching relations stacks on its worker role card', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [
    { name: 'first send', from: 'Lead', to: 'Do', kind: 'Delegation' },
    { name: 'second send', from: 'Lead', to: 'Do', kind: 'Completion' },
  ])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:part']),
    leaf({ key: 'task:part', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  expect(placedAt(placement, 'task:part')).toEqual({ role: makerRole.key, where: 'stacked' })
  expect(placement.lineQueues).toEqual([])
})

test('a waiting review queues on the unique relation into its reviewer stage', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [{ name: 'checked', from: 'Do', to: 'Check', kind: 'Completion' }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:review', stage: 'Do', reviewer: pipelineRole.key, direction, phase: readyPhase() }),
  ]))
  expect(placedAt(placement, 'task:review')).toMatchObject({ role: pipelineRole.key, where: 'line' })
  expect(plainLine(placement.lineQueues[0]!.line)).toEqual({
    direction: String(direction.name),
    relation: 'checked',
    kind: 'Completion',
    from: 'Do',
    to: 'Check',
    fromRole: String(makerRole.key),
    toRole: String(pipelineRole.key),
  })
})

test('a waiting review with no matching relation stacks on its reviewer role card', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:review', stage: 'Do', reviewer: pipelineRole.key, direction, phase: readyPhase() }),
  ]))
  expect(placedAt(placement, 'task:review')).toEqual({ role: pipelineRole.key, where: 'stacked' })
  expect(placement.lineQueues).toEqual([])
})

test('a waiting review with multiple matching relations stacks on its reviewer role card', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check one', role: pipelineRole.key },
    { name: 'Check two', role: pipelineRole.key },
  ], [
    { name: 'first check', from: 'Do', to: 'Check one', kind: 'Completion' },
    { name: 'second check', from: 'Do', to: 'Check two', kind: 'Completion' },
  ])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:review', stage: 'Do', reviewer: pipelineRole.key, direction, phase: readyPhase() }),
  ]))
  expect(placedAt(placement, 'task:review')).toEqual({ role: pipelineRole.key, where: 'stacked' })
  expect(placement.lineQueues).toEqual([])
})

test('a self-reviewed task stacks on its own role card', () => {
  const direction = flow('Flow', [
    { name: 'Do one', role: makerRole.key },
    { name: 'Do two', role: makerRole.key },
  ], [{ name: 'handoff', from: 'Do one', to: 'Do two', kind: 'Completion' }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:review', stage: 'Do one', reviewer: makerRole.key, direction, phase: readyPhase() }),
  ]))
  expect(placedAt(placement, 'task:review')).toEqual({ role: makerRole.key, where: 'stacked' })
  expect(placement.lineQueues).toEqual([])
})

test('a line identity uses the task pinned direction when directions share stage names', () => {
  const stages = [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ]
  const alpha = flow('Alpha', stages, [{ name: 'alpha check', from: 'Do', to: 'Check', kind: 'Completion' }])
  const beta = flow('Beta', stages, [{ name: 'beta check', from: 'Do', to: 'Check', kind: 'Completion' }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:alpha', stage: 'Do', reviewer: pipelineRole.key, direction: alpha, phase: readyPhase(), changedIn: 1 }),
    leaf({ key: 'task:beta', stage: 'Do', reviewer: pipelineRole.key, direction: beta, phase: readyPhase(), changedIn: 2 }),
  ]))
  expect(placement.lineQueues).toHaveLength(2)
  const alphaLine = placement.lineQueues.find(({ tasks }) =>
    tasks.some((task) => task.key === taskKey('task:alpha')))!
  const betaLine = placement.lineQueues.find(({ tasks }) =>
    tasks.some((task) => task.key === taskKey('task:beta')))!
  expect(alphaLine.line).toMatchObject({ direction: alpha.name, relation: 'alpha check' })
  expect(betaLine.line).toMatchObject({ direction: beta.name, relation: 'beta check' })
  expect(plainLine(alphaLine.line)).not.toEqual(plainLine(betaLine.line))
})

test('several active tasks at one role fan out oldest change first', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:a', stage: 'Do', reviewer: pipelineRole.key, direction, phase: workingPhase, changedIn: 5 }),
    leaf({ key: 'task:z', stage: 'Do', reviewer: pipelineRole.key, direction, phase: workingPhase, changedIn: 1 }),
  ]))
  const active = roleAt(placement, makerRole.key).active.map((task) => task.key)
  expect(active).toEqual([taskKey('task:z'), taskKey('task:a')])
})

test('waiting tasks stay out of a role active list', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:work', stage: 'Do', reviewer: pipelineRole.key, direction, phase: workingPhase }),
    leaf({ key: 'task:wait', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase }),
  ]))
  const role = roleAt(placement, makerRole.key)
  expect(role.active.map((task) => task.key)).toEqual([taskKey('task:work')])
  expect(role.stacked.map((task) => task.key)).toEqual([taskKey('task:wait')])
})

test('line waiting tasks are ordered oldest waiting first', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:z', 'task:a', 'task:m']),
    leaf({ key: 'task:z', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 30 }),
    leaf({ key: 'task:a', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 10 }),
    leaf({ key: 'task:m', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 20 }),
  ]))
  expect(placement.lineQueues).toHaveLength(1)
  expect(placement.lineQueues[0]!.tasks.map((task) => task.key))
    .toEqual([taskKey('task:a'), taskKey('task:m'), taskKey('task:z')])
})

test('line waiting tasks with the same waiting time break ties by task key', () => {
  const direction = flow('Flow', [
    { name: 'Lead', role: hostRole.key },
    { name: 'Do', role: makerRole.key },
  ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
  const placement = workPlacement(projectOf([
    parent({ key: 'task:parent', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase },
      ['task:b', 'task:a']),
    leaf({ key: 'task:b', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 10 }),
    leaf({ key: 'task:a', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 10 }),
  ]))
  expect(placement.lineQueues[0]!.tasks.map((task) => task.key))
    .toEqual([taskKey('task:a'), taskKey('task:b')])
})

test('a waiting review is ordered by its queuedIn time', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ], [{ name: 'checked', from: 'Do', to: 'Check', kind: 'Completion' }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:a', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: reviewingWaiting(2), changedIn: 100 }),
    leaf({ key: 'task:b', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: readyPhase(), changedIn: 5 }),
    leaf({ key: 'task:c', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: reviewingWaiting(8), changedIn: 6 }),
  ]))
  expect(placement.lineQueues).toHaveLength(1)
  expect(placement.lineQueues[0]!.tasks.map((task) => task.key))
    .toEqual([taskKey('task:a'), taskKey('task:b'), taskKey('task:c')])
})

test('a role stack orders waiting tasks oldest first', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const placement = workPlacement(projectOf([
    leaf({ key: 'task:a', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 5 }),
    leaf({ key: 'task:z', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 2 }),
  ]))
  expect(roleAt(placement, makerRole.key).stacked.map((task) => task.key))
    .toEqual([taskKey('task:z'), taskKey('task:a')])
})

test('recheckingLabel names the criteria a recheck must judge', () => {
  const direction = flow('Flow', [
    { name: 'Do', role: makerRole.key },
    { name: 'Check', role: pipelineRole.key },
  ])
  const basis = {
    _tag: 'Recheck',
    outcomes: [],
    doneIn: 1,
    direction: { number: 1, value: direction },
    changed: [{ _tag: 'Direction', name: direction.name, brief: direction.brief }],
    removed: [],
  }
  const project = projectOf([
    leaf({ key: 'task:recheck', stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: readyPhase(basis) }),
  ])
  expect(String(recheckingLabel(project.tasks.get(taskKey('task:recheck'))!)))
    .toBe('Rechecking · Flow')
})
