/// <reference types="bun-types" />
import { describe, expect, test } from 'bun:test'
import { Schema } from 'effect'
import {
  Direction, Name, Project, Role, Summary, Task, TaskKey, type Of, type RoleKey,
} from '../../../core/schema/project.ts'
import { workPlacement, type WorkLine, type WorkPlacement } from '../../../core/derived/project/work-layout.ts'
import {
  draggedViewBox, fittedViewBox, matchedWorkRelationKey, pannedViewBox, viewBoxScale,
  withArrangedPlacement, withFilteredPlacement, withLineQueuePlacement, zoomedViewBox,
} from './work-canvas.ts'
import {
  workCanvasQueuedMoreWords, workCanvasWaitsForWords, workCanvasWorkingStackWords,
} from '../../words/project.ts'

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
  summary,
  brief: 'A test direction.',
  source: { _tag: 'Local' },
  labels: [],
  artifacts: [],
  stages: stages.map(({ name: stage, role }) => ({
    name: stage, role, brief: 'Do the stage.', where: { _tag: 'Project' },
  })),
  relations: relations.map(({ name: relation, from, to, kind = 'Completion' }) => ({
    name: relation, from, to, kind,
    summary: { lead: 'Hand the work on.', points: ['Keep the result.'] },
    handsOver: 'Hand the result over.', expectsBack: 'Return the result.',
  })),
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
const attemptResult = {
  _tag: 'Attempt',
  answer: 'Done.',
  files: [],
  reportedIn: 1,
  attempt,
  found: { _tag: 'None' },
  state: { _tag: 'None' },
}
const sentPhase = {
  _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}
const workingPhase = {
  _tag: 'Working', attempt, previous: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}
const readyPhase = {
  _tag: 'ReadyToReview', result: attemptResult, basis: { _tag: 'None' },
}
const splitPhase = {
  _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' },
}

const leaf = (input: {
  readonly key: string
  readonly stage: string
  readonly reviewer: Of<typeof RoleKey>
  readonly direction: Direction
  readonly phase: unknown
  readonly changedIn?: number
}) => ({
  key: input.key,
  name: input.key,
  summary: { lead: input.key + ' summary.', points: [input.key + ' point.'] },
  brief: input.key + ' brief.',
  stage: input.stage,
  reviewer: input.reviewer,
  responsibility,
  reviewerResponsibility: responsibility,
  direction: { number: 1, value: input.direction },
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

const parent = (
  input: {
    readonly key: string
    readonly stage: string
    readonly reviewer: Of<typeof RoleKey>
    readonly direction: Direction
    readonly phase: unknown
    readonly changedIn?: number
  },
  parts: readonly string[],
) => ({
  ...leaf(input),
  work: {
    _tag: 'Parent',
    partition: {
      why: 'Split into parts.',
      reviewFit: 'Review the whole.',
      parts: parts.map((task) => ({
        task, order: { _tag: 'Parallel' }, why: 'One part.',
      })),
    },
    previous: [],
    acceptedIn: 1,
  },
})

const projectOf = (tasks: readonly unknown[]): Project =>
  Schema.decodeUnknownSync(Project)({
    owner: { _tag: 'Human' },
    roles: { host: hostRole, pipeline: pipelineRole, work: [makerRole], removed: [] },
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

const taskOf = (input: {
  readonly key: string
  readonly stage: string
  readonly reviewer: Of<typeof RoleKey>
  readonly direction: Direction
  readonly phase: unknown
  readonly changedIn?: number
}): Task => Schema.decodeUnknownSync(Task)(leaf(input))

const drawnRelation = (key: string, direction: string) => ({
  key,
  name: 'send work',
  kind: 'Delegation' as const,
  summary,
  fromCard: 0,
  toCard: 1,
  fromId: '0',
  toId: '1',
  fromName: String(hostRole.name),
  toName: String(makerRole.name),
  path: 'M 0 0 L 100 0',
  marker: 'delegation' as const,
  pill: { x: 20, y: -12, width: 60, height: 24, cx: 50, cy: 0 },
  direction: Name.make(direction),
  fromRole: hostRole.key,
  toRole: makerRole.key,
})

const workLine = (direction: string): WorkLine => ({
  direction: Name.make(direction),
  relation: Name.make('send work'),
  kind: 'Delegation',
  from: Name.make('Lead'),
  to: Name.make('Do'),
  fromRole: hostRole.key,
  toRole: makerRole.key,
})

const parsedBox = (text: string) => {
  const parts = text.split(' ').map(Number)
  return { x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! }
}

describe('ticket filtering', () => {
  const twoTicketProject = () => {
    const direction = flow('Flow', [
      { name: 'Lead', role: hostRole.key },
      { name: 'Do', role: makerRole.key },
    ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
    return projectOf([
      parent({ key: 'task:alpha', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase }, ['task:alpha-work']),
      leaf({ key: 'task:alpha-work', stage: 'Do', reviewer: pipelineRole.key, direction, phase: workingPhase, changedIn: 1 }),
      parent({ key: 'task:beta', stage: 'Lead', reviewer: pipelineRole.key, direction, phase: splitPhase }, ['task:beta-work']),
      leaf({ key: 'task:beta-work', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 2 }),
    ])
  }

  test('the ticket filter keeps only placed tasks under the chosen root', () => {
    const project = twoTicketProject()
    const placement = workPlacement(project)
    const beta = TaskKey.make('task:beta')
    let keys: string[] = []
    withFilteredPlacement(project, placement, beta, (filtered) => {
      keys = [
        ...filtered.roles.flatMap((entry) => [...entry.active, ...entry.stacked]).map((task) => String(task.key)),
        ...filtered.lineQueues.flatMap((queue) => queue.tasks.map((task) => String(task.key))),
      ]
    })
    expect(keys).toEqual(['task:beta-work'])
  })

  test('the ticket filter keeps every role card in place', () => {
    const project = twoTicketProject()
    const placement = workPlacement(project)
    const beta = TaskKey.make('task:beta')
    let roleKeys: string[] = []
    withFilteredPlacement(project, placement, beta, (filtered) => {
      roleKeys = filtered.roles.map((entry) => String(entry.role.key))
    })
    expect(roleKeys).toEqual(['role:host', 'role:pipeline', 'role:maker'])
  })
})

describe('line matching and stacks', () => {
  test('a work line matches the drawn relation in its own direction', () => {
    const relations = [drawnRelation('relation:0:0', 'Flow A'), drawnRelation('relation:1:0', 'Flow B')]
    expect(matchedWorkRelationKey(workLine('Flow B'), relations)).toBe('relation:1:0')
  })

  test('a matched line queue stays on its drawn relation line', () => {
    const direction = flow('Flow', [
      { name: 'Lead', role: hostRole.key },
      { name: 'Do', role: makerRole.key },
    ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
    const queued = taskOf({ key: 'task:queued', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase })
    const placement: WorkPlacement = {
      roles: [
        { role: hostRole, active: [], stacked: [] },
        { role: makerRole, active: [], stacked: [] },
      ],
      lineQueues: [{ line: workLine('Flow'), tasks: [queued] }],
    }
    let lineKeys: string[] = []
    let waiting: string[] = []
    withArrangedPlacement(placement, [drawnRelation('relation:0:0', 'Flow')], (arranged) => {
      lineKeys = arranged.lineQueues.map((queue) => queue.relation.key)
      waiting = arranged.roles.flatMap((entry) => entry.waiting.map((task) => String(task.key)))
    })
    expect(lineKeys).toEqual(['relation:0:0'])
    expect(waiting).toEqual([])
  })

  test('an unmatched line queue stacks its tasks on the target role in wait order', () => {
    const direction = flow('Flow', [
      { name: 'Lead', role: hostRole.key },
      { name: 'Do', role: makerRole.key },
    ], [{ name: 'send work', from: 'Lead', to: 'Do', kind: 'Delegation' }])
    const stackedOld = taskOf({
      key: 'task:old', stage: 'Do', reviewer: pipelineRole.key, direction, phase: readyPhase, changedIn: 1,
    })
    const queuedMid = taskOf({
      key: 'task:mid', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 3,
    })
    const queuedNew = taskOf({
      key: 'task:new', stage: 'Do', reviewer: pipelineRole.key, direction, phase: sentPhase, changedIn: 5,
    })
    const placement: WorkPlacement = {
      roles: [
        { role: hostRole, active: [], stacked: [] },
        { role: makerRole, active: [], stacked: [stackedOld] },
      ],
      lineQueues: [{ line: workLine('Other direction'), tasks: [queuedNew, queuedMid] }],
    }
    let waiting: string[] = []
    let lineCount = -1
    withArrangedPlacement(placement, [drawnRelation('relation:0:0', 'Flow')], (arranged) => {
      lineCount = arranged.lineQueues.length
      waiting = arranged.roles.flatMap((entry) => entry.waiting.map((task) => String(task.key)))
    })
    expect(waiting).toEqual(['task:old', 'task:mid', 'task:new'])
    expect(lineCount).toBe(0)
  })
})

describe('line queue placement', () => {
  const direction = flow('Flow', [{ name: 'Do', role: makerRole.key }])
  const tasks = ['old', 'middle', 'newest'].map((name, index) =>
    taskOf({
      key: 'task:' + name, stage: 'Do', reviewer: pipelineRole.key, direction,
      phase: sentPhase, changedIn: index + 1,
    }))

  test('a line queue places full cards oldest first, nearest the role', () => {
    let keys: string[] = []
    let oldX = 0
    let newX = 0
    withLineQueuePlacement(tasks.slice(0, 2), 0, 0, 500, 0, null, (placement) => {
      keys = placement.cards.map((card) => String(card.task.key))
      oldX = placement.cards[0]?.x ?? 0
      newX = placement.cards[1]?.x ?? 0
    })
    expect(keys).toEqual(['task:old', 'task:middle'])
    expect(oldX).toBeGreaterThan(newX)
  })

  test('a full line queue puts the newest tasks in the stack at the line start', () => {
    let cardKeys: string[] = []
    let stackKeys: string[] = []
    let stackX = 0
    let firstX = 0
    withLineQueuePlacement(tasks, 0, 0, 500, 0, null, (placement) => {
      cardKeys = placement.cards.map((card) => String(card.task.key))
      stackKeys = placement.stack?.tasks.map((task) => String(task.key)) ?? []
      stackX = placement.stack?.x ?? 0
      firstX = placement.cards[0]?.x ?? 0
    })
    expect(cardKeys).toEqual(['task:old'])
    expect(stackKeys).toEqual(['task:middle', 'task:newest'])
    expect(stackX).toBeLessThan(firstX)
  })
})

describe('view box helpers', () => {
  test('zoomedViewBox keeps the cursor point fixed in view coordinates', () => {
    const text = zoomedViewBox('0 0 1000 500', '0 0 1000 500', 0.5, 250, 125, 0, 0, 1000, 500)
    expect(parsedBox(text)).toEqual({ x: 125, y: 62.5, width: 500, height: 250 })
  })

  test('zoomedViewBox clamps the view width to the zoom limits', () => {
    const zoomedIn = parsedBox(zoomedViewBox('0 0 1000 500', '0 0 1000 500', 0.001, 0, 0, 0, 0, 1000, 500))
    const zoomedOut = parsedBox(zoomedViewBox('0 0 1000 500', '0 0 1000 500', 100, 0, 0, 0, 0, 1000, 500))
    expect(zoomedIn.width).toBe(300)
    expect(zoomedOut.width).toBe(1600)
  })

  test('draggedViewBox moves the view opposite the drag in drawn units', () => {
    const text = draggedViewBox('0 0 1000 500', 100, 50, 0, 0, 1000, 500)
    expect(parsedBox(text)).toEqual({ x: -100, y: -50, width: 1000, height: 500 })
  })

  test('pannedViewBox moves the view by exact drawn units', () => {
    expect(parsedBox(pannedViewBox('0 0 1000 500', 10, -20)))
      .toEqual({ x: 10, y: -20, width: 1000, height: 500 })
  })

  test('fittedViewBox keeps the geometry view box unchanged', () => {
    expect(fittedViewBox('10 20 900 400')).toBe('10 20 900 400')
  })

  test('viewBoxScale uses the letterboxed meet scale', () => {
    expect(viewBoxScale('0 0 1000 500', 500, 500)).toBe(0.5)
  })
})

describe('canvas words', () => {
  test('raised wait wording names the owner or the acting role', () => {
    expect(workCanvasWaitsForWords(null)).toBe('Waits for you')
    expect(workCanvasWaitsForWords('Checker')).toBe('Waits for Checker')
  })

  test('the active stack label names the working count', () => {
    expect(workCanvasWorkingStackWords(3)).toBe('3 working')
  })

  test('the overflow stack label names the hidden queued count', () => {
    expect(workCanvasQueuedMoreWords(2)).toBe('+2 more queued')
  })
})
