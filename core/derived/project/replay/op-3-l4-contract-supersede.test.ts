import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { recordTaskCommands } from '../../../actions/task.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { reviewAs } from '../../../../src/store/task.probe.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, taskReviewCriteria, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'

const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})
const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: plan(part('first'), part('second')) },
  })).state
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const acceptContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, version: string) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
    const subject = { _tag: 'Contract', parent: parentKey } as const
    const drafted = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff' as const, session })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } },
      { _tag: 'Staff' as const, session })
    const record = submitted.state.proposals.get(proposal)
    if (!record) throw new Error('Missing contract proposal')
    const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
    const phase = assigned.state.proposals.get(proposal)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
    return (yield* cliProposal(journal, assigned.state, {
      ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review' as const, session, ...line, queuedIn: phase.assignment.queuedIn })).state
  })
const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file: 'first.txt', lines: { first: 1, last: 1 }, text: '7' } }
const contractFacts = (project: Project, key: Of<typeof TaskKey>) => taskReviewCriteria(project, project.tasks.get(key)!)
  .flatMap((criterion) => criterion._tag === 'Contract'
    ? [{ _tag: 'Holds' as const, criterion, evidence: quote }]
    : [])
const first = TaskKey.make('task:first')

test('accepting V3 while the V2 recheck is ReadyToReview supersedes it once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:v1'), 'v1')
    // Finish the first part under V1 (no contract criteria at its first review).
    state = (yield* staffInput(journal, { line: 'Task', key: first, move: 'next', read: state.read, input: {} })).state
    state = (yield* staffInput(journal, {
      line: 'Task', key: first, read: state.read, move: 'next',
      input: { attempt: 1, answer: 'Checked result', files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
    })).state
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    const reviewer = yield* startChild(journal, state, first, session, 'Review')
    state = (yield* submit(journal, {
      line: 'Task', key: first, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, { line: 'Task', key: first })) }))).state
    expect(state.tasks.get(first)?.phase._tag).toBe('Done')

    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:v2'), 'v2')
    let phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected the V2 recheck')
    expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])

    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:v3'), 'v3')
    phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected one superseded recheck')
    expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect(phase.basis.removed).toEqual([])
    // Exactly one recheck: the V2 list is gone, and the part is still not a new attempt.
    expect(phase.result._tag).toBe('Attempt')
    if (phase.result._tag !== 'Attempt') throw new Error('Expected the same result')
    expect(Number(phase.result.attempt.number)).toBe(1)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('accepting V3 while the V2 recheck is Reviewing Waiting supersedes it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:w-v1'), 'v1')
    state = (yield* staffInput(journal, { line: 'Task', key: first, move: 'next', read: state.read, input: {} })).state
    state = (yield* staffInput(journal, {
      line: 'Task', key: first, read: state.read, move: 'next',
      input: { attempt: 1, answer: 'Checked result', files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
    })).state
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    const reviewer = yield* startChild(journal, state, first, session, 'Review')
    state = (yield* submit(journal, {
      line: 'Task', key: first, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, { line: 'Task', key: first })) }))).state
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:w-v2'), 'v2')
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    expect(state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:w-v3'), 'v3')
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected the superseded recheck')
    expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
  })))))

test('a live recheck child cannot report the old list; its stop rechecks the newest', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:a-v1'), 'v1')
    state = (yield* staffInput(journal, { line: 'Task', key: first, move: 'next', read: state.read, input: {} })).state
    state = (yield* staffInput(journal, {
      line: 'Task', key: first, read: state.read, move: 'next',
      input: { attempt: 1, answer: 'Checked result', files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
    })).state
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    let reviewer = yield* startChild(journal, state, first, session, 'Review')
    state = (yield* submit(journal, {
      line: 'Task', key: first, read: reviewer.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, { line: 'Task', key: first })) }))).state
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:a-v2'), 'v2')
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    reviewer = yield* startChild(journal, state, first, session, 'Review')
    state = reviewer.state
    const assigned = state.tasks.get(first)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned') throw new Error('Expected the fresh child')
    const line = { line: 'Task', key: first } as const
    const child = reviewAs(state, line)
    const before = state.read
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:a-v3'), 'v3')
    // The acceptance stops the assigned child (the adapter confirms the process) and releases
    // the review on the newest promises in its own append.
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected the released recheck')
    expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
      ['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck'],
    ])
    // The released child's late report is refused, never merged into the new basis.
    const late = yield* Effect.result(submit(journal, {
      ...line, read: state.read, move: 'review',
      input: { facts: { outcomes: contractFacts(state, first), findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(child) })))
    expect(late).toMatchObject({ _tag: 'Failure' })
  })))))

test('a part that started under V1 reviews the promises accepted before it reports', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:p-v1'), 'v1')
    state = (yield* staffInput(journal, { line: 'Task', key: first, move: 'next', read: state.read, input: {} })).state
    const working = state.tasks.get(first)?.phase
    if (working?._tag !== 'Working' || working.attempt.contract._tag !== 'Present')
      throw new Error('Expected a V1 pin')
    // V2 is accepted while the part is still producing its result.
    state = yield* acceptContract(journal, state, ProposalKey.make('proposal:p-v2'), 'v2')
    state = (yield* staffInput(journal, {
      line: 'Task', key: first, read: state.read, move: 'next',
      input: { attempt: 1, answer: 'Checked result', files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
    })).state
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview') throw new Error('Expected the report')
    expect(taskReviewCriteria(state, state.tasks.get(first)!)
      .filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    // The first review must name the accepted promises; without them it is refused.
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    expect(state.tasks.get(first)?.phase._tag).toBe('Reviewing')
  })))))
