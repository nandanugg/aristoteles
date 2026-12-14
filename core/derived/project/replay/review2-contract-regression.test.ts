import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { recheckUnaffected } from '../guidance-changes.ts'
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
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract, taskReviewCriteria,
  type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'

// The Codex Brief-2 contract-recheck probe, inverted: the test asserts the fixed behaviour.
const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Part = {
  readonly task: Of<typeof TaskKey>
  readonly name: string
  readonly summary: { readonly lead: string; readonly points: readonly string[] }
  readonly brief: string
  readonly labels: readonly unknown[]
  readonly artifact: { readonly _tag: 'None' }
  readonly stage: string
  readonly reviewer: string
  readonly order: { readonly _tag: 'Parallel' }
  readonly why: string
}
const part = (key: string): Part => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Parallel' },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const plan = (...parts: readonly Part[]) => ({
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
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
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
    ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
  }, { _tag: 'Staff', session })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
  }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
})
const beginPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { line: 'Task', key, move: 'next', read: project.read, input: {} })
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const working = project.tasks.get(key)?.phase._tag === 'Sent'
      ? (yield* beginPart(journal, project, key)).state : project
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

test('a contract recheck asks only for the current contract’s promises and completes on them', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state, parentKey, plan(part('recheck-first'), part('recheck-second')))
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    const old = acceptedContract(state, parentKey)!
    const first = TaskKey.make('task:recheck-first')
    state = yield* finishPart(journal, state, first, 'first.txt')
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2')

    const rechecked = state.tasks.get(first)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    // The current version's promises are the only ones to check. The part's Done outcomes
    // never named the withdrawn version, so nothing is dropped; the new ones are all new.
    expect(rechecked.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    expect(rechecked.basis.removed).toEqual([])
    expect(recheckUnaffected(state, state.tasks.get(first)!, rechecked.basis)).toEqual([])

    const ready = yield* recordTaskCommands(journal, first, state.read, [])
    const assigned = yield* startChild(journal, ready.state, first, session, 'Review')
    const criteria = taskReviewCriteria(assigned.state, assigned.state.tasks.get(first)!)
    expect(criteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    const line = { line: 'Task', key: first } as const
    const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'first.txt', text: '7', lines: { first: 1, last: 1 } } } as const
    const review = (facts: unknown) => submit(journal, { ...line, read: assigned.state.read, move: 'review', input: { facts } })
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))

    // A promise the current contract no longer carries is not a review fact, and the current
    // promises alone complete the recheck.
    const withdrawnCriteria = promises('v1').map((text) => ({ _tag: 'Contract' as const, text }))
    const withdrawn = facts(withdrawnCriteria, quote)
    expect(yield* Effect.result(review({ outcomes: withdrawn, findings: [] })))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const current = facts(criteria.filter(({ _tag }) => _tag === 'Contract'), quote)
    const done = yield* review({ outcomes: current, findings: [] })
    const phase = done.state.tasks.get(first)?.phase
    expect(phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
    if (phase?._tag !== 'Done' || phase.result._tag !== 'Attempt')
      throw new Error('Expected the recheck to complete on the current contract')
    expect(phase.outcomes.flatMap((outcome) => 'criterion' in outcome && outcome.criterion._tag === 'Contract'
      ? [outcome.criterion.text] : [])).toEqual([...promises('v2')])
    // The attempt keeps the contract it worked under; the completion stores no reviewed pin.
    expect(phase.result.attempt.contract).toMatchObject({
      _tag: 'Present', version: { acceptedIn: old.acceptedIn },
    })
    expect(phase).not.toHaveProperty('reviewed')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
  })))))

const facts = (criteria: readonly { readonly _tag: string }[], quote: {
  readonly source: { readonly _tag: 'None' };
  readonly observed: {
    readonly _tag: 'Quote'; readonly file: string; readonly text: string;
    readonly lines: { readonly first: number; readonly last: number }
  }
}) => criteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) => ({
  _tag: 'Holds' as const, criterion, evidence: quote,
}))

// B18: a completed recheck stores no reviewed pin. The Done outcomes are the proof, and the
// parent’s criteria are the current accepted contract, not a part’s historical attempt pin.
const quoteFor = (file: string) => ({ source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, text: '7', lines: { first: 1, last: 1 } } })
const completeRecheck = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) =>
  Effect.gen(function* () {
    const ready = yield* recordTaskCommands(journal, key, project.read, [])
    const assigned = yield* startChild(journal, ready.state, key, session, 'Review')
    const line = { line: 'Task', key } as const
    return (yield* submit(journal, {
      ...line, read: assigned.state.read, move: 'review',
      input: { facts: {
        outcomes: facts(taskReviewCriteria(assigned.state, assigned.state.tasks.get(key)!), quoteFor(file)), findings: [],
      } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
  })

test('a completed contract recheck leaves the parent’s criteria on the current contract', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    const first = TaskKey.make('task:pin-first')
    const second = TaskKey.make('task:pin-second')
    state = yield* openParent(journal, state, parentKey, plan(part('pin-first'), part('pin-second')))
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:pin-v1'), 'v1')
    const old = acceptedContract(state, parentKey)!
    state = yield* finishPart(journal, state, first, 'pin-first.txt')
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:pin-v2'), 'v2')
    const recheck = state.tasks.get(first)?.phase
    if (recheck?._tag !== 'ReadyToReview' || recheck.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    state = yield* completeRecheck(journal, state, first, 'pin-first.txt')
    const completed = state.tasks.get(first)?.phase
    if (completed?._tag !== 'Done' || completed.result._tag !== 'Attempt')
      throw new Error('Expected the recheck Done')
    const v2 = acceptedContract(state, parentKey)!
    // The attempt keeps the V1 contract it worked under; no reviewed pin is stored.
    expect(completed.result.attempt.contract).toMatchObject({ _tag: 'Present', version: { acceptedIn: old.acceptedIn } })
    expect(completed).not.toHaveProperty('reviewed')
    expect(completed.outcomes.flatMap((outcome) => 'criterion' in outcome && outcome.criterion._tag === 'Contract'
      ? [outcome.criterion.text] : [])).toEqual([...promises('v2')])
    expect(v2.acceptedIn).toBeGreaterThan(old.acceptedIn)

    state = yield* finishPart(journal, state, second, 'pin-second.txt')
    const parent = state.tasks.get(parentKey)!
    expect(parent.phase._tag).toBe('Reviewing')
    // The parent’s criteria come from the accepted contract, not the parts’ attempt pins.
    const parentCriteria = taskReviewCriteria(state, parent)
    expect(parentCriteria.filter(({ _tag }) => _tag === 'Contract').map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    expect(parentCriteria.some((criterion) => criterion._tag === 'Contract' && criterion.text.startsWith('v1:'))).toBe(false)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('another accepted contract rechecks the completed part from its Done outcomes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    const first = TaskKey.make('task:v3-first')
    const second = TaskKey.make('task:v3-second')
    state = yield* openParent(journal, state, parentKey, plan(part('v3-first'), part('v3-second')))
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:v3-v1'), 'v1')
    state = yield* finishPart(journal, state, first, 'v3-first.txt')
    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:v3-v2'), 'v2')
    state = yield* completeRecheck(journal, state, first, 'v3-first.txt')
    // The part is Done under its V2 review while its sibling still waits and the parent stays Split.
    expect(state.tasks.get(parentKey)?.phase._tag).toBe('Split')
    expect(state.tasks.get(second)?.phase._tag).toBe('Sent')

    state = yield* acceptContract(journal, state, parentKey, ProposalKey.make('proposal:v3-v3'), 'v3')
    const phase = state.tasks.get(first)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
      throw new Error('Expected the reviewed part to recheck')
    expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v3')])
    expect(phase.basis.removed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual([...promises('v2')])
    expect(phase.basis).not.toHaveProperty('contract')
    // The unreviewed sibling never carried V2, so no V3 recheck reaches it.
    expect(state.tasks.get(second)?.phase._tag).toBe('Sent')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))
