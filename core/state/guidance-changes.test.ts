import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  ContractText, Direction, DirectionVersion, ProposalKey, ReadPosition, TaskKey, acceptedVersion,
  promptCriteriaIn, taskPromptCriteria, taskReviewCriteria,
  type Of, type Project, type Task,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { recheckUnaffected } from './guidance-changes.ts'
import { fold, historyOf, readPosition } from './project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, minorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import {
  acceptDirection, activateTasks, artifactQuote, draftFor, promptDirection, resultInput, reviewAs,
  taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'

const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

const part = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Plan the change',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
type Part = ReturnType<typeof part>
const plan = (...parts: readonly Part[]) => ({
  why: 'Run the independent parts together.',
  reviewFit: 'The handoff fits one review.',
  parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [],
    ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
    const { key: draftKey, ...draft } = draftFor(project, key)
    return (yield* ownerInput(journal, {
      line: 'Task', key: draftKey, read: project.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition },
    })).state
  })
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const acceptContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state : project
    const reported = yield* staffInput(journal, {
      line: 'Task', key, read: working.read, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })
const quoteFor = (file: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file, text: '7', lines: { first: 1, last: 1 } },
})
const contractFacts = (criteria: readonly { readonly _tag: string }[], file: string) =>
  criteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) => ({
    _tag: 'Holds' as const, criterion, evidence: quoteFor(file),
  }))
const completeRecheck = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const ready = yield* recordTaskCommands(journal, key, project.read, [])
    const assigned = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: assigned.state.read, move: 'review',
      input: {
        facts: {
          outcomes: contractFacts(taskReviewCriteria(assigned.state, assigned.state.tasks.get(key)!), file),
          findings: [],
        },
      },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  })

const completedV2Recheck = (journal: Journal, prefix: string) => Effect.gen(function* () {
  let state = yield* projectFor(journal)
  const first = TaskKey.make(`task:${prefix}-first`)
  const second = TaskKey.make(`task:${prefix}-second`)
  state = yield* openParent(journal, state, parentKey, plan(part(`${prefix}-first`), part(`${prefix}-second`)))
  state = yield* acceptContract(journal, state, parentKey, ProposalKey.make(`proposal:${prefix}-v1`), 'v1')
  state = yield* finishPart(journal, state, first, `${prefix}-first.txt`)
  state = yield* acceptContract(journal, state, parentKey, ProposalKey.make(`proposal:${prefix}-v2`), 'v2')
  state = yield* completeRecheck(journal, state, first, `${prefix}-first.txt`)
  return { state, first, second }
})

test('accepting a newer contract on a Done part with no prior contract outcomes opens a Recheck with only the current contract’s promises in changed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    const first = TaskKey.make('task:basis-first')
    state = yield* openParent(journal, state, parentKey, plan(part('basis-first'), part('basis-second')))
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:basis-v1'), 'v1')
    state = yield* finishPart(journal, state, first, 'basis-first.txt')
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:basis-v2'), 'v2')
    const rechecked = state.tasks.get(first)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    expect(rechecked.basis.changed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    expect(rechecked.basis.removed).toEqual([])
  })))))

test('recheckUnaffected returns empty for a contract recheck when the part’s prior Done outcomes named no contract promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    const first = TaskKey.make('task:unaffected-first')
    state = yield* openParent(journal, state, parentKey, plan(part('unaffected-first'), part('unaffected-second')))
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:unaffected-v1'), 'v1')
    state = yield* finishPart(journal, state, first, 'unaffected-first.txt')
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:unaffected-v2'), 'v2')
    const task = state.tasks.get(first)!
    if (task.phase._tag !== 'ReadyToReview' || task.phase.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    expect(recheckUnaffected(state, task, task.phase.basis)).toEqual([])
  })))))

test('parent review criteria follow the current accepted contract after a part completes a contract recheck', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: afterRecheck, second } = yield* completedV2Recheck(journal, 'pin')
    const state = yield* finishPart(journal, afterRecheck, second, 'pin-second.txt')
    const parent = state.tasks.get(parentKey)!
    expect(parent.phase._tag).toBe('Reviewing')
    const parentCriteria = taskReviewCriteria(state, parent)
    expect(parentCriteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    expect(parentCriteria.some((criterion) => criterion._tag === 'Contract' && criterion.text.startsWith('v1:'))).toBe(false)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('accepting a subsequent contract rechecks a completed part from its Done outcomes against the new contract’s promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: afterV2, first, second } = yield* completedV2Recheck(journal, 'v3')
    if (afterV2.tasks.get(parentKey)?.phase._tag !== 'Split' || afterV2.tasks.get(second)?.phase._tag !== 'Sent')
      throw new Error('Expected the parent to remain Split while the sibling waits in Sent')
    const state = yield* acceptContract(journal, afterV2, parentKey, ProposalKey.make('proposal:v3-v3'), 'v3')
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
      throw new Error('Expected the reviewed part to recheck')
    expect(phase.basis.changed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect(phase.basis.removed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    expect(phase.basis).not.toHaveProperty('contract')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('accepting a subsequent contract leaves an unreviewed Sent sibling in Sent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: afterV2, second } = yield* completedV2Recheck(journal, 'sibling')
    if (afterV2.tasks.get(second)?.phase._tag !== 'Sent')
      throw new Error('Expected the sibling to wait in Sent before accepting the next contract')
    const state = yield* acceptContract(journal, afterV2, parentKey, ProposalKey.make('proposal:sibling-v3'), 'v3')
    expect(state.tasks.get(second)?.phase._tag).toBe('Sent')
  })))))

const openV2Recheck = (journal: Journal, prefix: string) => Effect.gen(function* () {
  let state = yield* projectFor(journal)
  const first = TaskKey.make(`task:${prefix}-first`)
  state = yield* openParent(journal, state, parentKey, plan(part(`${prefix}-first`), part(`${prefix}-second`)))
  state = yield* acceptContract(journal, state, parentKey, ProposalKey.make(`proposal:${prefix}-v1`), 'v1')
  state = yield* finishPart(journal, state, first, `${prefix}-first.txt`)
  state = yield* acceptContract(journal, state, parentKey, ProposalKey.make(`proposal:${prefix}-v2`), 'v2')
  const phase = state.tasks.get(first)?.phase
  if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
    throw new Error('Expected the V2 contract recheck in ReadyToReview')
  return { state, first }
})

test('accepting a newer contract while a contract recheck is ReadyToReview supersedes it once on the same attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: v2Recheck, first } = yield* openV2Recheck(journal, 'supersede-ready')
    const state = yield* acceptContract(journal, v2Recheck, parentKey, ProposalKey.make('proposal:supersede-ready-v3'), 'v3')
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
      throw new Error('Expected one superseded Recheck in ReadyToReview')
    expect(phase.basis.changed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect(phase.basis.removed).toEqual([])
    expect(phase.result._tag).toBe('Attempt')
    if (phase.result._tag !== 'Attempt') throw new Error('Expected the same attempt result')
    expect(Number(phase.result.attempt.number)).toBe(1)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('accepting a newer contract while a contract recheck is Reviewing Waiting supersedes it with the newest promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: v2Recheck, first } = yield* openV2Recheck(journal, 'supersede-waiting')
    const waiting = (yield* recordTaskCommands(journal, first, v2Recheck.read, [])).state
    const before = waiting.tasks.get(first)?.phase
    if (before?._tag !== 'Reviewing' || before.assignment._tag !== 'Waiting')
      throw new Error('Expected the V2 contract recheck in Reviewing Waiting')
    const state = yield* acceptContract(journal, waiting, parentKey, ProposalKey.make('proposal:supersede-waiting-v3'), 'v3')
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
      throw new Error('Expected the superseded Recheck in ReadyToReview')
    expect(phase.basis.changed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect(phase.basis.removed).toEqual([])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

const revisedPrompt = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((item) => ({ ...item, brief: text })),
  })),
})
const promptV2 = revisedPrompt('Use clearer wording.')
const promptV3 = revisedPrompt('Use the clearest wording.')
const latestAcceptedDirection = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}
const promptFacts = (project: Project, key: Of<typeof TaskKey>) => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: 'Holds' as const, criterion, evidence: artifactQuote })),
  findings: [],
})
const recheckChangedFacts = (project: Project, key: Of<typeof TaskKey>) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return {
    outcomes: promptCriteriaIn(taskPromptCriteria(project, project.tasks.get(key)!), phase.basis.changed)
      .map((criterion) => ({ _tag: 'Holds' as const, criterion, evidence: artifactQuote })),
    findings: [],
  }
}
const submitReview = (journal: Journal, project: Project, key: Of<typeof TaskKey>, facts: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, { ...taskLine, key, read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, { line: 'Task', key }, live)) }),
  )
}
const assignedDirectionRecheck = (journal: Journal) => Effect.gen(function* () {
  const working = yield* toWorking(journal, promptDirection)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const reviewer = (yield* startChild(journal, ready.state, taskKey, session, 'Review')).state
  const done = (yield* submitReview(journal, reviewer, taskKey, promptFacts(reviewer, taskKey))).state
  const rechecking = yield* acceptDirection(journal, done, promptV2, latestAcceptedDirection(done))
  return (yield* startChild(journal, rechecking, taskKey, session, 'Review')).state
})

test('accepting a newer direction while a recheck is assigned releases it in the same append onto a Recheck basis with the newest changed rule', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const beforeAssign = yield* assignedDirectionRecheck(journal)
    const before = beforeAssign.read
    const state = yield* acceptDirection(journal, beforeAssign, promptV3, latestAcceptedDirection(beforeAssign))
    const phase = state.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
      throw new Error('Expected ReadyToReview with a Recheck basis')
    expect(phase.basis.changed.map((criterion) =>
      criterion._tag === 'Contract' ? criterion.text : criterion.brief).join()).toContain('Use the clearest wording.')
    expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
      ['Proposal', 'accept'], ['Task', 'release'], ['Task', 'recheck'],
    ])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('reviewing a superseded direction recheck against its newest changed criteria completes the task as Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assignedV2 = yield* assignedDirectionRecheck(journal)
    const superseded = yield* acceptDirection(journal, assignedV2, promptV3, latestAcceptedDirection(assignedV2))
    const ready = yield* recordTaskCommands(journal, taskKey, superseded.read, [])
    const assignedV3 = (yield* startChild(journal, ready.state, taskKey, session, 'Review')).state
    const done = (yield* submitReview(journal, assignedV3, taskKey, recheckChangedFacts(assignedV3, taskKey))).state
    expect(done.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))))

const promptRule = promptDirection.standards[0]!.rules[0]!
const unrelatedPromptDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  summary: { lead: 'A different summary only.', points: ['The summary differs but the brief does not.'] },
})
const noRuleDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  labels: ['System'],
  standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [] })),
})
const extraRuleDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  labels: ['System'],
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [promptRule, { ...promptRule, name: 'Extra rule', brief: 'Also mention the audience.' }],
  })),
})
const duplicateRulesDirection = (count: number): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  labels: ['System'],
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: Array.from({ length: count }, () => promptRule),
  })),
})
const promptFactsWith = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', ev: unknown = artifactQuote,
) => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: verdict, criterion, evidence: ev })),
  findings: [],
})
const recheckChangedFactsWith = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', ev: unknown = artifactQuote,
) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return {
    outcomes: promptCriteriaIn(taskPromptCriteria(project, project.tasks.get(key)!), phase.basis.changed)
      .map((criterion) => ({ _tag: verdict, criterion, evidence: ev })),
    findings: [],
  }
}
const completePromptTask = (journal: Journal, value: Direction = promptDirection) => Effect.gen(function* () {
  const working = yield* toWorking(journal, value)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const reviewer = (yield* startChild(journal, ready.state, taskKey, session, 'Review')).state
  return yield* submitReview(journal, reviewer, taskKey, promptFacts(reviewer, taskKey))
})
const recheckBasisOf = (project: Project, key: Of<typeof TaskKey> = taskKey) => {
  const phase = project.tasks.get(key)?.phase
  if ((phase?._tag !== 'Reviewing' && phase?._tag !== 'ReadyToReview') || phase.basis._tag !== 'Recheck')
    throw new Error('Expected a Recheck basis')
  return phase.basis
}
const doneOutcomesOf = (project: Project, key: Of<typeof TaskKey> = taskKey) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Done') throw new Error('Expected Done')
  return phase.outcomes
}
const chainPart = (key: Of<typeof TaskKey>) => ({
  task: key, name: key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
  order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const completePromptParent = (journal: Journal, value: Direction, piece: Of<typeof TaskKey>) => Effect.gen(function* () {
  const created = yield* create(journal)
  const active = yield* activateTasks(journal, created.state, value)
  const { key: root, ...draft } = draftFor(active)
  const partitioned = (yield* ownerInput(journal, {
    line: 'Task', key: root, read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: {
        why: 'Place the work with the staff who do it.',
        reviewFit: 'The result fits one review.',
        parts: [chainPart(piece)],
      },
    },
  })).state
  const working = (yield* staffInput(journal, { line: 'Task', key: piece, read: partitioned.read, move: 'next', input: {} })).state
  const reported = (yield* staffInput(journal, {
    line: 'Task', key: piece, read: working.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{ path: 'piece.txt', image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const ready = (yield* recordTaskCommands(journal, piece, reported.read, [])).state
  const partChild = (yield* startChild(journal, ready, piece, session, 'Review')).state
  const partDone = (yield* submitReview(journal, partChild, piece, promptFactsWith(partChild, piece, 'Holds', quoteFor('piece.txt')))).state
  const rootChild = (yield* startChild(journal, partDone, root, session, 'Review')).state
  const rootDone = (yield* submitReview(journal, rootChild, root, promptFactsWith(rootChild, root, 'Holds', quoteFor('piece.txt')))).state
  return { root, state: rootDone }
})

test('accepting an identical direction leaves a Done task in Done with its pinned direction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const pinned = done.state.tasks.get(taskKey)!.direction
    const other = yield* acceptDirection(journal, done.state, unrelatedPromptDirection, latestAcceptedDirection(done.state))
    const identical = yield* acceptDirection(journal, other, promptDirection, latestAcceptedDirection(other))
    expect(identical.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(identical.tasks.get(taskKey)!.direction).toEqual(pinned)
  })))))

test('accepting a direction with a revised rule records the diff on the Recheck basis', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, promptV2, latestAcceptedDirection(done.state))
    const basis = recheckBasisOf(accepted)
    expect(basis.direction.value).toEqual(promptV2)
    expect(basis.changed).toHaveLength(1)
    expect(basis.removed).toHaveLength(1)
    expect(basis.doneIn).toBe(done.event.number)
  })))))

test('recheckUnaffected carries the unchanged Direction Holds outcome when a rule changes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, promptV2, latestAcceptedDirection(done.state))
    const unaffected = recheckUnaffected(accepted, accepted.tasks.get(taskKey)!, recheckBasisOf(accepted))
    expect(unaffected).toHaveLength(1)
    expect(unaffected[0]).toMatchObject({ _tag: 'Holds', criterion: { _tag: 'Direction' } })
  })))))

test('completing a direction recheck preserves the earlier Done outcomes in completion history', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const before = doneOutcomesOf(done.state)
    const accepted = yield* acceptDirection(journal, done.state, promptV2, latestAcceptedDirection(done.state))
    const child = (yield* startChild(journal, accepted, taskKey, session, 'Review')).state
    yield* submitReview(journal, child, taskKey, recheckChangedFacts(child, taskKey))
    const history = Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null)), journalGuidance(journal).snapshot()))
    expect(history.completed.size).toBe(2)
    expect(history.completed.get(done.event.number)?.result.outcomes).toEqual(before)
  })))))

test('accepting a direction that removes a rule opens a Recheck with only the removed rule', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, noRuleDirection, latestAcceptedDirection(done.state))
    const basis = recheckBasisOf(accepted)
    expect(basis.changed).toHaveLength(0)
    expect(basis.removed).toHaveLength(1)
    expect(recheckUnaffected(accepted, accepted.tasks.get(taskKey)!, basis)).toHaveLength(1)
  })))))

test('completing a rule-removal recheck drops the removed rule outcome from Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, noRuleDirection, latestAcceptedDirection(done.state))
    const child = (yield* startChild(journal, accepted, taskKey, session, 'Review')).state
    const final = (yield* submitReview(journal, child, taskKey, { outcomes: [], findings: [] })).state
    expect(final.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Done', outcomes: [{ criterion: { _tag: 'Direction' } }],
    })
  })))))

test('accepting the same rule-free direction again leaves the completed task in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, noRuleDirection, latestAcceptedDirection(done.state))
    const child = (yield* startChild(journal, accepted, taskKey, session, 'Review')).state
    const final = (yield* submitReview(journal, child, taskKey, { outcomes: [], findings: [] })).state
    const repeated = yield* acceptDirection(journal, final, noRuleDirection, final.tasks.get(taskKey)!.direction)
    expect(repeated.tasks.get(taskKey)?.phase._tag).toBe('Done')
  })))))

test('accepting a direction with an added rule lists only the new rule in changed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, extraRuleDirection, latestAcceptedDirection(done.state))
    const basis = recheckBasisOf(accepted)
    expect(basis.changed).toHaveLength(1)
    expect(basis.changed[0]).toMatchObject({ name: 'Extra rule' })
    expect(basis.removed).toHaveLength(0)
  })))))

test('recheckUnaffected carries both prior outcomes when a direction adds a rule', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, extraRuleDirection, latestAcceptedDirection(done.state))
    expect(recheckUnaffected(accepted, accepted.tasks.get(taskKey)!, recheckBasisOf(accepted))).toHaveLength(2)
  })))))

test('completing an added-rule recheck merges the new rule outcome into Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, extraRuleDirection, latestAcceptedDirection(done.state))
    const child = (yield* startChild(journal, accepted, taskKey, session, 'Review')).state
    const final = (yield* submitReview(journal, child, taskKey, recheckChangedFacts(child, taskKey))).state
    expect(doneOutcomesOf(final)).toHaveLength(3)
  })))))

test('accepting a direction with a third equal rule marks one changed criterion', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal, duplicateRulesDirection(2))
    const accepted = yield* acceptDirection(journal, done.state, duplicateRulesDirection(3), done.state.tasks.get(taskKey)!.direction)
    const basis = recheckBasisOf(accepted)
    expect(basis.changed).toHaveLength(1)
    expect(basis.removed).toHaveLength(0)
  })))))

test('recheckUnaffected carries two prior rule outcomes when a third equal rule is added', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal, duplicateRulesDirection(2))
    const accepted = yield* acceptDirection(journal, done.state, duplicateRulesDirection(3), done.state.tasks.get(taskKey)!.direction)
    const unaffected = recheckUnaffected(accepted, accepted.tasks.get(taskKey)!, recheckBasisOf(accepted))
    expect(unaffected.filter((outcome) => outcome.criterion._tag === 'Rule')).toHaveLength(2)
  })))))

test('completing a duplicate-rule recheck records three rule outcomes in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal, duplicateRulesDirection(2))
    const accepted = yield* acceptDirection(journal, done.state, duplicateRulesDirection(3), done.state.tasks.get(taskKey)!.direction)
    const fresh = (yield* startChild(journal, accepted, taskKey, session, 'Review')).state
    const final = (yield* submitReview(journal, fresh, taskKey, recheckChangedFacts(fresh, taskKey))).state
    expect(doneOutcomesOf(final).filter((outcome) => outcome.criterion._tag === 'Rule')).toHaveLength(3)
  })))))

test('completing a superseded direction recheck records both outcomes in completion history', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assignedV2 = yield* assignedDirectionRecheck(journal)
    const superseded = yield* acceptDirection(journal, assignedV2, promptV3, latestAcceptedDirection(assignedV2))
    const ready = yield* recordTaskCommands(journal, taskKey, superseded.read, [])
    const assignedV3 = (yield* startChild(journal, ready.state, taskKey, session, 'Review')).state
    yield* submitReview(journal, assignedV3, taskKey, recheckChangedFacts(assignedV3, taskKey))
    const history = Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null)), journalGuidance(journal).snapshot()))
    const latest = [...history.completed.values()].filter(({ task }) => task === taskKey).at(-1)
    expect(latest?.result.outcomes).toHaveLength(2)
  })))))

test('accepting a direction-brief change leaves a Done child part in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:parent-tier-keep-piece')
    const { state: rootDone } = yield* completePromptParent(journal, promptDirection, piece)
    const whole = Schema.decodeUnknownSync(Direction)({ ...promptDirection, brief: 'State the whole purpose differently.' })
    const accepted = yield* acceptDirection(journal, rootDone, whole, latestAcceptedDirection(rootDone))
    expect(accepted.tasks.get(piece)?.phase._tag).toBe('Done')
  })))))

test('accepting a direction-brief change reopens a Done parent with a Direction-only Recheck basis', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:parent-tier-basis-piece')
    const { root, state: rootDone } = yield* completePromptParent(journal, promptDirection, piece)
    const whole = Schema.decodeUnknownSync(Direction)({ ...promptDirection, brief: 'State the whole purpose differently.' })
    const accepted = yield* acceptDirection(journal, rootDone, whole, latestAcceptedDirection(rootDone))
    const basis = recheckBasisOf(accepted, root)
    expect(accepted.tasks.get(root)?.phase._tag).toBe('Reviewing')
    expect(basis.changed).toHaveLength(1)
    expect(basis.changed[0]).toMatchObject({ _tag: 'Direction' })
    expect(recheckUnaffected(accepted, accepted.tasks.get(root)!, basis)).toHaveLength(0)
  })))))

test('completing a parent-tier Recheck returns the parent to Done in completion history', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:parent-tier-done-piece')
    const { root, state: rootDone } = yield* completePromptParent(journal, promptDirection, piece)
    const whole = Schema.decodeUnknownSync(Direction)({ ...promptDirection, brief: 'State the whole purpose differently.' })
    const accepted = yield* acceptDirection(journal, rootDone, whole, latestAcceptedDirection(rootDone))
    const parentReviewer = (yield* startChild(journal, accepted, root, session, 'Review')).state
    const parentAgain = (yield* submitReview(journal, parentReviewer, root, recheckChangedFactsWith(parentReviewer, root, 'Holds', quoteFor('piece.txt')))).state
    expect(parentAgain.tasks.get(root)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null)), journalGuidance(journal).snapshot())).completed.size).toBe(3)
  })))))

const scopedDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  labels: ['System'],
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    scope: { _tag: 'Where', role: { _tag: 'Anyone' }, labels: [{ name: 'System', value: 'Missing' }] },
  })),
})
const broadDirection = Schema.decodeUnknownSync(Direction)({
  ...scopedDirection,
  standards: scopedDirection.standards.map((standard) => ({ ...standard, scope: { _tag: 'Everywhere' } })),
})

test('broadening a standard scope to match a Done part returns its Done parent to Split', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:scoped-split-piece')
    const { root, state: rootDone } = yield* completePromptParent(journal, scopedDirection, piece)
    const accepted = yield* acceptDirection(journal, rootDone, broadDirection, latestAcceptedDirection(rootDone))
    expect(accepted.tasks.get(root)?.phase._tag).toBe('Split')
  })))))

test('broadening a standard scope to match a Done part opens a Recheck with the newly matching criteria', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:scoped-basis-piece')
    const { state: rootDone } = yield* completePromptParent(journal, scopedDirection, piece)
    const accepted = yield* acceptDirection(journal, rootDone, broadDirection, latestAcceptedDirection(rootDone))
    const phase = accepted.tasks.get(piece)?.phase
    expect(phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
    const basis = (phase as Extract<Task['phase'], { _tag: 'Reviewing' }>).basis
    if (basis._tag !== 'Recheck') throw new Error('Expected the scoped recheck')
    expect(basis.changed).toHaveLength(2)
    expect(basis.removed).toHaveLength(0)
  })))))

test('completing a newly-scoped part recheck returns its Split parent to Reviewing', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:scoped-review-piece')
    const { root, state: rootDone } = yield* completePromptParent(journal, scopedDirection, piece)
    const accepted = yield* acceptDirection(journal, rootDone, broadDirection, latestAcceptedDirection(rootDone))
    const partReviewer = (yield* startChild(journal, accepted, piece, session, 'Review')).state
    const partAgain = (yield* submitReview(journal, partReviewer, piece, promptFactsWith(partReviewer, piece, 'Holds', quoteFor('piece.txt')))).state
    expect(partAgain.tasks.get(piece)?.phase._tag).toBe('Done')
    expect(partAgain.tasks.get(root)?.phase._tag).toBe('Reviewing')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(partAgain)
  })))))

test('accepting a newer direction while a reworked recheck is Reviewing resets retryCount to 0 under a None basis', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assignedV2 = yield* assignedDirectionRecheck(journal)
    const broken = (yield* submitReview(journal, assignedV2, taskKey, recheckChangedFactsWith(assignedV2, taskKey, 'Breaks'))).state
    const reported = yield* staffInput(journal, resultInput(broken.read))
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.state.read, [])).state
    const superseded = yield* acceptDirection(journal, ready, promptV3, latestAcceptedDirection(ready))
    expect(superseded.tasks.get(taskKey)).toMatchObject({
      retryCount: 0, direction: { value: promptV3 }, phase: { _tag: 'ReadyToReview', basis: { _tag: 'None' } },
    })
  })))))

test('superseding an open recheck back to the original direction produces an empty Recheck diff', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, promptV2, latestAcceptedDirection(done.state))
    const restored = yield* acceptDirection(journal, accepted, promptDirection, latestAcceptedDirection(accepted))
    expect(restored.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', basis: { _tag: 'Recheck', changed: [], removed: [] },
    })
  })))))

test('recheckUnaffected retains the original rule outcome when an open recheck is superseded back to the original direction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, promptV2, latestAcceptedDirection(done.state))
    const restored = yield* acceptDirection(journal, accepted, promptDirection, latestAcceptedDirection(accepted))
    const unaffected = recheckUnaffected(restored, restored.tasks.get(taskKey)!, recheckBasisOf(restored))
    expect(unaffected.filter((outcome) => outcome.criterion._tag === 'Rule')).toHaveLength(1)
  })))))

test('completing a restored-direction recheck with empty review facts keeps the original rule outcome in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* completePromptTask(journal)
    const accepted = yield* acceptDirection(journal, done.state, promptV2, latestAcceptedDirection(done.state))
    const restored = yield* acceptDirection(journal, accepted, promptDirection, latestAcceptedDirection(accepted))
    const ready = (yield* recordTaskCommands(journal, taskKey, restored.read, [])).state
    const child = (yield* startChild(journal, ready, taskKey, session, 'Review')).state
    const final = (yield* submitReview(journal, child, taskKey, { outcomes: [], findings: [] })).state
    expect(final.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(doneOutcomesOf(final).some((outcome) => outcome.criterion._tag === 'Rule' && outcome.criterion.brief === promptRule.brief)).toBe(true)
  })))))
