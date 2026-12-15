/// <reference types="bun-types" />
import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import {
  Direction, Name, OpeningRole, Owner, Projection, ProposalValue, QuestionKey,
  Staff, StoredEvent, StoredEvents, Subscription, TaskKey,
  type Of, type Project,
} from '../../../core/schema/project.ts'
import { fold } from '../../../core/state/project.ts'
import { openPageProject } from './project-state.ts'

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
    _tag: 'Role', name: host.name, icon: host.icon, ...host.responsibility.value,
  })],
  [Name.make(`Role/${pipeline.key}@1`), Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role', name: pipeline.name, icon: pipeline.icon, ...pipeline.responsibility.value,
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
