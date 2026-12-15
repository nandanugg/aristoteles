/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import {
  Direction, EventNumber, Name, OpeningRole, Owner, Projection, PromptCriterion, ProposalValue, QuestionKey,
  ReadPosition, Staff, StaffSessionKey, StoredEvent, StoredEvents, Subscription, TaskKey,
  type Of, type Project,
} from '../../../core/schema/project.ts'
import { continuingBatch, fold, foldWithHistory, readPosition } from '../../../core/state/project.ts'
import { openPageProject, receiveProjectPayload, replaceProjectSnapshot } from './project-state.ts'

const at = '2026-01-01T00:00:00.000Z'
const root = TaskKey.make('task:root')
const first = TaskKey.make('task:first')
const second = TaskKey.make('task:second')
const secondQuestion = QuestionKey.make('question:second')
const firstQuestion = QuestionKey.make('question:first')

const role = (name: 'host' | 'pipeline') => Schema.decodeUnknownSync(OpeningRole)({
  key: 'role:' + name,
  name,
  icon: `https://example.test/roles/${name}.svg`,
  responsibility: {
    number: 1,
    acceptedIn: 1,
    value: {
      summary: { lead: 'Review work.', points: ['Check the output against the direction.'] },
      introduction: 'Start with the evidence.',
      duties: ['Check output'],
    },
  },
})

const host = role('host')
const pipeline = role('pipeline')
const owner = Schema.decodeUnknownSync(Owner)({ _tag: 'Human' })
const subscription = Schema.decodeUnknownSync(Subscription)({
  key: 'subscription:local',
  account: 'test',
  plan: 'fixed',
  usageWindow: 300,
  sessions: { _tag: 'Unlimited' },
  estimate: { _tag: 'NoEstimate' },
})
const staff = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff',
  key: 'staff:worker',
  name: 'Worker',
  roles: [host.key, pipeline.key],
  subagents: { _tag: 'Present', count: 2, model: 'test-model', roles: [host.key, pipeline.key] },
  model: 'test-model',
  launch: 'agent',
  brief: { _tag: 'None' },
  why: 'Read the evidence.',
  subscription: subscription.key,
  checks: [{ _tag: 'Started' }, { _tag: 'Watched' }],
})
const direction = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction',
  name: 'Write a document',
  summary: { lead: 'Show the evidence for every result.', points: ['Each result names what it changed.'] },
  brief: 'A direction for detached projection tests.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  stages: [
    { name: 'Write', role: host.key, brief: 'Write the document.', where: { _tag: 'Project' } },
    { name: 'Review', role: pipeline.key, brief: 'Review the document.', where: { _tag: 'Project' } },
  ],
  relations: [
    {
      name: 'Write completion',
      from: 'Write',
      to: 'Review',
      kind: 'Completion',
      summary: { lead: 'Review the written document.', points: ['Check the result against the direction.'] },
      handsOver: 'Hand the document to review.',
      expectsBack: 'Say whether the document holds the direction.',
    },
  ],
  standards: [{
    _tag: 'Standard',
    name: 'Evidence',
    summary: { lead: 'Report what the checks show.', points: ['Cite the observation behind each claim.'] },
    brief: 'Report what the checks show.',
    scope: { _tag: 'Everywhere' },
    rules: [{
      _tag: 'Rule',
      name: 'Checks hold',
      brief: 'Verify the document.',
      verification: { _tag: 'Command', text: 'bun test' },
      knownBreaks: [],
      examples: {
        holds: [{ _tag: 'MadeUp', text: 'The document cites its evidence.' }],
        breaks: [{ _tag: 'MadeUp', text: 'The document omits evidence.' }],
      },
    }],
  }],
})

const guidanceEntries: ReadonlyArray<readonly [Of<typeof Name>, ProposalValue]> = [
  [Name.make(`Role/${host.key}@1`), Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role',
    change: { _tag: 'Added', name: host.name, icon: host.icon, ...host.responsibility.value },
  })],
  [Name.make(`Role/${pipeline.key}@1`), Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role',
    change: { _tag: 'Added', name: pipeline.name, icon: pipeline.icon, ...pipeline.responsibility.value },
  })],
  [Name.make('Staffing/staffing@1'), Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Staffing',
    staff: [Schema.encodeSync(Staff)(staff)],
    subscriptions: [Schema.encodeSync(Subscription)(subscription)],
  })],
  [Name.make(`Direction/${direction.name}@1`), direction],
]
const guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = new Map(guidanceEntries)

const part = (task: Of<typeof TaskKey>, after: readonly Of<typeof TaskKey>[] = []) => ({
  task,
  name: String(task),
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  stage: 'Write',
  reviewer: pipeline.key,
  labels: [],
  artifact: { _tag: 'None' as const },
  order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const },
  why: 'This part fits one attempt.',
})

const firstPart = part(first)
const secondPart = part(second, [first])

const decodeEvent = Schema.decodeUnknownSync(StoredEvent)
const events: readonly StoredEvent[] = [
  decodeEvent({
    number: 1, at, actor: { _tag: 'Human' }, read: 0,
    line: 'Project', from: null, move: 'open',
    input: {
      owner,
      roles: { host: Schema.encodeSync(OpeningRole)(host), pipeline: Schema.encodeSync(OpeningRole)(pipeline), work: [] },
      staff: Schema.encodeSync(Staff)(staff),
      subscription: Schema.encodeSync(Subscription)(subscription),
      phase: 'Started',
    },
  }),
  decodeEvent({
    number: 2, at, actor: { _tag: 'Human' }, read: 1,
    line: 'Project', from: 'Started', move: 'apply',
    input: { _tag: 'Version', version: { kind: 'Role', name: host.key, number: 1 } },
  }),
  decodeEvent({
    number: 3, at, actor: { _tag: 'Human' }, read: 2,
    line: 'Project', from: 'Started', move: 'apply',
    input: { _tag: 'Version', version: { kind: 'Role', name: pipeline.key, number: 1 } },
  }),
  decodeEvent({
    number: 4, at, actor: { _tag: 'Human' }, read: 3,
    line: 'Project', from: 'Started', move: 'apply',
    input: { _tag: 'Version', version: { kind: 'Staffing', name: 'staffing', number: 1 } },
  }),
  decodeEvent({
    number: 5, at, actor: { _tag: 'Human' }, read: 4,
    line: 'Project', from: 'Started', move: 'apply',
    input: { _tag: 'Version', version: { kind: 'Direction', name: direction.name, number: 1 } },
  }),
  decodeEvent({
    number: 6, at, actor: { _tag: 'Human' }, read: 5,
    line: 'Task', key: root, from: null, move: 'open',
    input: {
      _tag: 'Partition',
      name: 'Deliver the document',
      summary: { lead: 'Deliver the document.', points: ['Split into two parts.'] },
      brief: 'Deliver the document in two parts.',
      stage: 'Write',
      reviewer: pipeline.key,
      direction: { kind: 'Direction', name: direction.name, number: 1 },
      labels: [],
      artifact: { _tag: 'None' },
      run: { _tag: 'None' },
      partition: {
        why: 'Split into two sequential parts.',
        reviewFit: 'Each part fits one review.',
        parts: [firstPart, secondPart],
      },
    },
  }),
  decodeEvent({
    number: 7, at, actor: { _tag: 'Human' }, read: 6,
    line: 'Task', key: first, from: null, move: 'open',
    input: { _tag: 'Part', ...firstPart },
  }),
  decodeEvent({
    number: 8, at, actor: { _tag: 'Human' }, read: 7,
    line: 'Task', key: second, from: null, move: 'open',
    input: { _tag: 'Part', ...secondPart },
  }),
  decodeEvent({
    number: 9, at, actor: { _tag: 'Human' }, read: 8,
    line: 'Question', owner: { _tag: 'Task', key: second }, key: secondQuestion, from: null, move: 'open',
    input: {
      to: { _tag: 'Human' },
      text: 'Should the second part keep the same heading?',
      expects: { _tag: 'ShortAnswer' },
    },
  }),
  decodeEvent({
    number: 10, at, actor: { _tag: 'Human' }, read: 9,
    line: 'Question', owner: { _tag: 'Task', key: first }, key: firstQuestion, from: null, move: 'open',
    input: {
      to: { _tag: 'Human' },
      text: 'Should the first part include a table of contents?',
      expects: { _tag: 'ShortAnswer' },
    },
  }),
  decodeEvent({
    number: 11, at, actor: { _tag: 'Human' }, read: 10,
    line: 'Question', owner: { _tag: 'Task', key: second }, key: secondQuestion, from: 'Open', move: 'answer',
    input: { answer: { _tag: 'ShortAnswer', text: 'Yes, keep the same heading.' } },
  }),
]

const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents })
const openBase = (project: Project, prefix: readonly StoredEvent[]) =>
  Result.getOrThrow(openPageProject({
    ...Schema.encodeSync(Snapshot)({ project, events: prefix }),
    guidance: [...guidance].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
  }, () => {}))

test("page.current() returns a detached projection copy so mutating its tasks or questions maps does not alter subsequent page.receive(suffix) folds or the page's internal projection", () => {
  const prefix = events.slice(0, 9)
  const suffix = events.slice(9)
  const before = Result.getOrThrow(fold(prefix, null, guidance))!
  const expected = Result.getOrThrow(fold(events, null, guidance))!

  const clean = openBase(before, prefix)
  const tampered = openBase(before, prefix)

  const shown = tampered.current()!
  expect(shown).not.toBe(tampered.current())
  expect(Reflect.get(shown.tasks, 'delete').call(shown.tasks, first)).toBe(true)
  const other = shown.tasks.get(second)!
  expect(other.questions.size).toBe(1)
  Reflect.get(other.questions as unknown as object, 'clear').call(other.questions)

  expect(Result.getOrThrow(clean.receive(suffix))).toEqual(expected)
  expect(Result.getOrThrow(tampered.receive(suffix))).toEqual(expected)
  expect(tampered.current()!.tasks.has(first)).toBe(true)
  expect(tampered.current()!.tasks.get(second)!.questions.get(secondQuestion)?.state._tag).toBe('Answered')
})

const otherPiece = TaskKey.make('task:serial-other')
const workerSession = StaffSessionKey.make('session:' + '1'.repeat(32))
const humanActor = { _tag: 'Human' as const }
const sessionActor = { _tag: 'Session' as const, key: workerSession }
const sharedFile = 'shared.txt'

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Write a serial document',
  brief: 'A direction for serial completion tests.',
  standards: [{
    _tag: 'Standard',
    name: 'Evidence',
    summary: { lead: 'Use clear wording.', points: ['Cite the observation behind each claim.'] },
    brief: 'Use clear wording.',
    scope: { _tag: 'Everywhere' },
    rules: [{
      _tag: 'Rule',
      name: 'Readable result',
      brief: 'Use clear wording.',
      verification: {
        _tag: 'Prompt',
        question: 'Is the result clear?',
        source: { _tag: 'Quote', file: sharedFile, lines: { first: 1, last: 1 }, text: 'A1' },
      },
      knownBreaks: [],
      examples: {
        holds: [{ _tag: 'MadeUp', text: 'Use a clear result.' }],
        breaks: [{ _tag: 'MadeUp', text: 'Done, details omitted.' }],
      },
    }],
  }],
})

const repairGuidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = new Map([
  ...guidanceEntries.slice(0, 3),
  [Name.make(`Direction/${serialDirection.name}@1`), serialDirection],
])

const encodeCriterion = Schema.encodeSync(PromptCriterion)
const partCriteria = [
  encodeCriterion(serialDirection.standards[0]!),
  encodeCriterion(serialDirection.standards[0]!.rules[0]! as Of<typeof PromptCriterion>),
]
const rootCriteria = [
  encodeCriterion({ _tag: 'Direction', name: serialDirection.name, brief: serialDirection.brief }),
]
const fileImage = (contents: string, changed: number) => ({
  path: sharedFile,
  image: { _tag: 'Present' as const, contents },
  changed: [{ first: changed, last: changed }],
})
const quoteOf = (line: number, text: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: sharedFile, lines: { first: line, last: line }, text },
})
const partFindings = (evidence: ReturnType<typeof quoteOf>) => ({
  outcomes: partCriteria.map((criterion) => ({ _tag: 'Holds' as const, criterion, evidence })),
  notes: [],
})

const firstDoneIn = EventNumber.make(15)
const firstCitedEvidence = {
  ...quoteOf(3, 'C1'),
  source: { _tag: 'Part' as const, task: first, doneIn: firstDoneIn },
}
const rootBreakingOutcomes = rootCriteria.map((criterion) => ({
  _tag: 'Breaks' as const, criterion, evidence: firstCitedEvidence,
}))

const repairEvents: readonly StoredEvent[] = [
  events[0]!,
  events[1]!,
  events[2]!,
  events[3]!,
  decodeEvent({
    number: 5, at, actor: humanActor, read: 4,
    line: 'Project', from: 'Started', move: 'apply',
    input: { _tag: 'Version', version: { kind: 'Direction', name: serialDirection.name, number: 1 } },
  }),
  decodeEvent({
    number: 6, at, actor: humanActor, read: 5,
    line: 'Session', key: workerSession, from: null, move: 'open',
    input: { staff: staff.key, staffedIn: 4 },
  }),
  decodeEvent({
    number: 7, at, actor: humanActor, read: 6,
    line: 'Session', key: workerSession, from: 'Starting', move: 'next',
    input: { address: { _tag: 'Pane', id: '%2' } },
  }),
  decodeEvent({
    number: 8, at, actor: humanActor, read: 7,
    line: 'Task', key: root, from: null, move: 'open',
    input: {
      _tag: 'Partition',
      name: 'Deliver the document',
      summary: { lead: 'Deliver the document.', points: ['Split into two parts.'] },
      brief: 'Deliver the document in two parts.',
      stage: 'Write',
      reviewer: pipeline.key,
      direction: { kind: 'Direction', name: serialDirection.name, number: 1 },
      labels: [],
      artifact: { _tag: 'None' },
      run: { _tag: 'None' },
      partition: {
        why: 'Split into two sequential parts.',
        reviewFit: 'Each part fits one review.',
        parts: [firstPart, secondPart],
      },
    },
  }),
  decodeEvent({
    number: 9, at, actor: humanActor, read: 8,
    line: 'Task', key: first, from: null, move: 'open',
    input: { _tag: 'Part', ...firstPart },
  }),
  decodeEvent({
    number: 10, at, actor: humanActor, read: 9,
    line: 'Task', key: second, from: null, move: 'open',
    input: { _tag: 'Part', ...secondPart },
  }),
  decodeEvent({
    number: 11, at, actor: sessionActor, read: 10,
    line: 'Task', key: first, from: 'Sent', move: 'next', input: { staffedIn: 4, where: 'Session' },
  }),
  decodeEvent({
    number: 12, at, actor: sessionActor, read: 11,
    line: 'Task', key: first, from: 'Working', move: 'next',
    input: { attempt: 1, answer: 'Checked result', files: [fileImage('A1\nFACT\nC1', 3)] },
  }),
  decodeEvent({
    number: 13, at, actor: humanActor, read: 12,
    line: 'Task', key: first, from: 'ReadyToReview', move: 'next', input: { outcomes: [] },
  }),
  decodeEvent({
    number: 14, at, actor: sessionActor, read: 13,
    line: 'Task', key: first, from: 'Reviewing', move: 'assign', input: { staffedIn: 4 },
  }),
  decodeEvent({
    number: 15, at, actor: sessionActor, read: 14,
    line: 'Task', key: first, from: 'Reviewing', move: 'next',
    input: { findings: partFindings(quoteOf(3, 'C1')), queuedIn: 13 },
  }),
  decodeEvent({
    number: 16, at, actor: sessionActor, read: 15,
    line: 'Task', key: second, from: 'Sent', move: 'next', input: { staffedIn: 4, where: 'Session' },
  }),
  decodeEvent({
    number: 17, at, actor: sessionActor, read: 16,
    line: 'Task', key: second, from: 'Working', move: 'next',
    input: { attempt: 1, answer: 'Checked result', files: [fileImage('B1\nFACT\nC1', 1)] },
  }),
  decodeEvent({
    number: 18, at, actor: humanActor, read: 17,
    line: 'Task', key: second, from: 'ReadyToReview', move: 'next', input: { outcomes: [] },
  }),
  decodeEvent({
    number: 19, at, actor: sessionActor, read: 18,
    line: 'Task', key: second, from: 'Reviewing', move: 'assign', input: { staffedIn: 4 },
  }),
  decodeEvent({
    number: 20, at, actor: sessionActor, read: 19,
    line: 'Task', key: second, from: 'Reviewing', move: 'next',
    input: { findings: partFindings(quoteOf(2, 'FACT')), queuedIn: 18 },
  }),
  decodeEvent({
    number: 21, at, actor: humanActor, read: 20,
    line: 'Task', key: root, from: 'Split', move: 'next',
    input: { results: [{ task: first, doneIn: 15 }, { task: second, doneIn: 20 }] },
  }),
  decodeEvent({
    number: 22, at, actor: humanActor, read: 21,
    line: 'Task', key: root, from: 'ReadyToReview', move: 'next', input: { outcomes: [] },
  }),
  decodeEvent({
    number: 23, at, actor: sessionActor, read: 22,
    line: 'Task', key: root, from: 'Reviewing', move: 'assign', input: { staffedIn: 4 },
  }),
  decodeEvent({
    number: 24, at, actor: sessionActor, read: 23,
    line: 'Task', key: root, from: 'Reviewing', move: 'back',
    input: { _tag: 'Review', findings: { outcomes: rootBreakingOutcomes, notes: [] }, queuedIn: 22 },
  }),
  decodeEvent({
    number: 25, at, actor: humanActor, read: 24,
    line: 'Task', key: first, from: 'Done', move: 'back',
    input: { _tag: 'Break', breaks: rootBreakingOutcomes },
  }),
  decodeEvent({
    number: 26, at, actor: sessionActor, read: 25,
    line: 'Task', key: first, from: 'Sent', move: 'next', input: { staffedIn: 4, where: 'Session' },
  }),
  decodeEvent({
    number: 27, at, actor: sessionActor, read: 26,
    line: 'Task', key: first, from: 'Working', move: 'next',
    input: { attempt: 2, answer: 'Checked result', files: [fileImage('B1\nFACT\nC1repair', 3)] },
  }),
  decodeEvent({
    number: 28, at, actor: humanActor, read: 27,
    line: 'Task', key: first, from: 'ReadyToReview', move: 'next', input: { outcomes: [] },
  }),
  decodeEvent({
    number: 29, at, actor: sessionActor, read: 28,
    line: 'Task', key: first, from: 'Reviewing', move: 'assign', input: { staffedIn: 4 },
  }),
  decodeEvent({
    number: 30, at, actor: sessionActor, read: 29,
    line: 'Task', key: first, from: 'Reviewing', move: 'next',
    input: { findings: partFindings(quoteOf(1, 'B1')), queuedIn: 28 },
  }),
  decodeEvent({
    number: 31, at, actor: humanActor, read: 30,
    line: 'Task', key: root, from: 'Split', move: 'next',
    input: { results: [{ task: first, doneIn: 30 }, { task: second, doneIn: 20 }] },
  }),
  decodeEvent({
    number: 32, at, actor: humanActor, read: 31,
    line: 'Task', key: root, from: 'ReadyToReview', move: 'next', input: { outcomes: [] },
  }),
]

const repairPrefix = repairEvents.slice(0, 29)
const repairSuffix = repairEvents.slice(29)
const encodedRepairSuffix = Schema.encodeSync(StoredEvents)(repairSuffix)
const openSerialBase = (project: Project, prefix: readonly StoredEvent[]) =>
  Result.getOrThrow(openPageProject({
    ...Schema.encodeSync(Snapshot)({ project, events: prefix }),
    guidance: [...repairGuidance].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
  }, () => {}))

test('page.history() returns a detached map of frozen completed results whose mutation attempts do not alter subsequent receiveProjectPayload folds', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const expected = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const held = page.history()
  const exposed = held.completed.get(firstDoneIn)!

  expect(Object.keys(held).sort()).toEqual(['appliedIn', 'completed', 'guidance', 'meter', 'snapshot', 'versions'])
  expect(Object.isFrozen(exposed)).toBe(true)
  expect(Reflect.set(exposed, 'task', otherPiece)).toBe(false)
  expect(Reflect.set(exposed.result.result, 'reportedIn', 0)).toBe(false)
  const changed = held.completed as unknown as Map<unknown, unknown>
  changed.set(firstDoneIn, { ...exposed, task: otherPiece })

  expect(Result.getOrThrow(receiveProjectPayload(page, encodedRepairSuffix))).toEqual(expected)
})

test("two page instances opened from the same snapshot fold the same suffix identically after a caller attempts to mutate one page's returned history", () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const clean = openSerialBase(before, repairPrefix)
  const tampered = openSerialBase(before, repairPrefix)
  const returned = tampered.history().completed.get(firstDoneIn)!

  expect(Reflect.set(returned, 'task', otherPiece)).toBe(false)
  const changed = tampered.history().completed as unknown as Map<unknown, unknown>
  changed.set(firstDoneIn, { ...returned, task: otherPiece })

  expect(Result.getOrThrow(receiveProjectPayload(tampered, encodedRepairSuffix)))
    .toEqual(Result.getOrThrow(receiveProjectPayload(clean, encodedRepairSuffix)))
})

test('openPageProject refuses a bare projection without its folded journal prefix', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  expect(openPageProject(Schema.encodeSync(Projection)(before), () => {})).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
})

test('replaceProjectSnapshot refuses a bare projection without its folded journal prefix', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const after = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  expect(replaceProjectSnapshot(page, Schema.encodeSync(Projection)(after))).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
})

test('page.replace refuses a Folded built from a bare projection without a journal snapshot', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const bare = Result.getOrThrow(foldWithHistory([], before, repairGuidance))
  expect(page.replace(bare)).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
})

test('openPageProject refuses a snapshot payload supplying a compiled history array instead of journal events', () => {
  expect(openPageProject({ project: null, history: [] }, () => {})).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
})

const numberedEvent = (number: number) => ({ number } as never)
const serialSnapshot = (prefix: readonly StoredEvent[]) => ({
  ...Schema.encodeSync(Snapshot)({ project: Result.getOrThrow(fold(prefix, null, repairGuidance)), events: prefix }),
  guidance: [...repairGuidance].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
})

test('continuingBatch returns an empty list when every event is at or before the current read', () => {
  expect(Result.getOrThrow(continuingBatch(ReadPosition.make(2), [numberedEvent(1), numberedEvent(2)]))).toEqual([])
})

test('continuingBatch strips overlapped events at or before the current read', () => {
  expect(Result.getOrThrow(continuingBatch(ReadPosition.make(2), [numberedEvent(2), numberedEvent(3), numberedEvent(4)])))
    .toEqual([numberedEvent(3), numberedEvent(4)])
})

test('continuingBatch refuses a batch with a front gap as Stale', () => {
  expect(continuingBatch(ReadPosition.make(2), [numberedEvent(4)])).toMatchObject({
    _tag: 'Failure', failure: { code: 'Stale' },
  })
})

test('continuingBatch refuses a batch with a hole between events as InvalidInput', () => {
  expect(continuingBatch(ReadPosition.make(2), [numberedEvent(3), numberedEvent(5)])).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
})

test('continuingBatch refuses a batch with a repeated event number as InvalidInput', () => {
  expect(continuingBatch(ReadPosition.make(2), [numberedEvent(3), numberedEvent(4), numberedEvent(4)])).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
})

test('receiveProjectPayload refuses a batch missing the next event as Stale without changing page state', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const shown = page.current()!
  expect(receiveProjectPayload(page, encodedRepairSuffix.slice(1))).toMatchObject({
    _tag: 'Failure', failure: { code: 'Stale' },
  })
  expect(page.current()).toEqual(shown)
})

test('receiveProjectPayload refuses a batch with a middle hole as InvalidInput without applying earlier events', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const shown = page.current()!
  expect(receiveProjectPayload(page, [encodedRepairSuffix[0], encodedRepairSuffix[2]])).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
  expect(page.current()).toEqual(shown)
})

test('receiveProjectPayload refuses a reordered batch as Stale without changing page state', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const shown = page.current()!
  expect(receiveProjectPayload(page, [encodedRepairSuffix[1], encodedRepairSuffix[0], encodedRepairSuffix[2]])).toMatchObject({
    _tag: 'Failure', failure: { code: 'Stale' },
  })
  expect(page.current()).toEqual(shown)
})

test('receiveProjectPayload refuses a batch with a repeated event as InvalidInput without changing page state', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const shown = page.current()!
  expect(receiveProjectPayload(page, [encodedRepairSuffix[0], encodedRepairSuffix[0], encodedRepairSuffix[1], encodedRepairSuffix[2]])).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
  expect(page.current()).toEqual(shown)
})

test('receiveProjectPayload folds a complete multi-event batch to the authoritative projection', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const expected = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  expect(Result.isSuccess(receiveProjectPayload(page, encodedRepairSuffix))).toBe(true)
  expect(page.current()).toEqual(expected)
})

test('receiveProjectPayload appends a complete multi-event batch to page.events()', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  expect(Result.isSuccess(receiveProjectPayload(page, encodedRepairSuffix))).toBe(true)
  expect(page.events()).toEqual(repairEvents)
})

test('replaceProjectSnapshot refuses an older snapshot as InvalidInput without rewinding page state', () => {
  const expected = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(expected, repairEvents)
  expect(replaceProjectSnapshot(page, serialSnapshot(repairPrefix))).toMatchObject({
    _tag: 'Failure', failure: { code: 'InvalidInput' },
  })
  expect(page.current()).toEqual(expected)
})

test('replaceProjectSnapshot accepts an equal-read snapshot keeping the same projection', () => {
  const expected = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(expected, repairEvents)
  expect(Result.getOrThrow(replaceProjectSnapshot(page, serialSnapshot(repairEvents)))).toEqual(expected)
  expect(page.current()).toEqual(expected)
})

test('replaceProjectSnapshot accepts an unopened snapshot on an unopened page as null', () => {
  const unopenedPayload = { project: null, events: [], guidance: [] }
  const unopened = Result.getOrThrow(openPageProject(unopenedPayload, () => {}))
  expect(Result.getOrThrow(replaceProjectSnapshot(unopened, unopenedPayload))).toBeNull()
  expect(unopened.current()).toBeNull()
})

test('replaceProjectSnapshot recovers a page to the authoritative state after a gapped batch is refused', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const expected = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  expect(receiveProjectPayload(page, encodedRepairSuffix.slice(1))).toMatchObject({
    _tag: 'Failure', failure: { code: 'Stale' },
  })
  expect(Result.getOrThrow(replaceProjectSnapshot(page, serialSnapshot(repairEvents)))).toEqual(expected)
  expect(page.current()).toEqual(expected)
})

test('replaceProjectSnapshot installs a newer snapshot at the newer read position', () => {
  const before = Result.getOrThrow(fold(repairPrefix, null, repairGuidance))!
  const expected = Result.getOrThrow(fold(repairEvents, null, repairGuidance))!
  const page = openSerialBase(before, repairPrefix)
  const newer = replaceProjectSnapshot(page, serialSnapshot(repairEvents))
  expect(Result.isSuccess(newer)).toBe(true)
  expect(page.current()).toEqual(expected)
  expect(readPosition(page.current())).toBe(expected.read)
})
