import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, taskReviewCriteria,
  type Of, type Project,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { recheckUnaffected } from './guidance-changes.ts'
import { fold } from './project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, minorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../src/store/task.probe.ts'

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
