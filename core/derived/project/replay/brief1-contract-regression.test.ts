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
  ContractText, Direction, ProposalKey, ReadPosition, TaskKey, acceptedContract, applicableContract,
  taskReviewCriteria, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'

// The Codex Brief-1 contract probes, inverted: each test now asserts the fixed behaviour.
const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Part = {
  readonly task: Of<typeof TaskKey>
  readonly name: string
  readonly summary: { readonly lead: string; readonly points: readonly string[] }
  readonly brief: string
  readonly stage: string
  readonly order: { readonly _tag: 'Parallel' } | {
    readonly _tag: 'Serial'; readonly after: readonly Of<typeof TaskKey>[]; readonly needs: 'Result'
  } | { readonly _tag: 'Independent' }
  readonly why: string
}
const base = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const part = (key: string): Part => ({ ...base(key), order: { _tag: 'Parallel' } })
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
const firstPartition = (prefix: string) => plan(
  part(prefix + '-first'),
  part(prefix + '-second'),
)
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

test('B4/B8: each broken promise keeps its own text on the part’s Done.back', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('break'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    const firstPart = TaskKey.make('task:break-first')
    const secondPart = TaskKey.make('task:break-second')
    project = yield* finishPart(journal, project, firstPart, 'break-first.txt')
    project = yield* finishPart(journal, project, secondPart, 'break-second.txt')
    expect(project.tasks.get(parentKey)?.phase._tag).toBe('Reviewing')

    const parentLine = { line: 'Task', key: parentKey } as const
    const assigned = yield* startChild(journal, project, parentKey, session, 'Review')
    const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'break-second.txt', lines: { first: 1, last: 1 }, text: '7' } } as const
    const broken = promises('v1')[0]!
    const other = { ...quote, observed: { ...quote.observed, file: 'break-first.txt' } }
    const raised = yield* submit(journal, {
      ...parentLine, read: assigned.state.read, move: 'review', input: { facts: {
        outcomes: taskReviewCriteria(assigned.state, assigned.state.tasks.get(parentKey)!).map((criterion) =>
          criterion._tag === 'Contract'
            ? { _tag: 'Breaks' as const, criterion, evidence: criterion.text === broken ? quote : other }
            : { _tag: 'Holds' as const, criterion, evidence: quote }),
        findings: [],
      } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, parentLine)) }))
    expect(raised.state.tasks.get(parentKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { _tag: 'Retained', feedback: { _tag: 'BrokenPromise' } },
    })

    const assessed = yield* staffInput(journal, {
      line: 'Task', key: parentKey, read: raised.state.read, move: 'assess',
      input: { missed: 'Guidance', why: 'The first promise was not kept.' },
    })
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
    const replacement = promises('replacement')
    const submitted = yield* cliProposal(journal, assessed.state, {
      ...line, move: 'submit', input: {
        subject: { _tag: 'Contract', parent: parentKey }, value: { _tag: 'Contract', promises: replacement, basis: { _tag: 'None' } },
        risk: { _tag: 'None' },
      },
    }, { _tag: 'Staff', session })
    const proposal = submitted.state.proposals.get(line.key)
    if (!proposal) throw new Error('Missing replacement contract')
    const review = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const phase = review.state.proposals.get(line.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
    const accepted = yield* cliProposal(journal, review.state, {
      ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })

    expect(accepted.following.map(({ line: eventLine, from, move }) => [eventLine, from, move]))
      .toContainEqual(['Task', 'Raised', 'applyFix'])
    expect(Result.getOrThrow(Result.flip(fold([accepted.event], review.state, journalGuidance(journal).snapshot()))))
      .toMatchObject({ code: 'WrongMove' })
    const parent = accepted.state.tasks.get(parentKey)!
    expect(parent.phase).toMatchObject({ _tag: 'Split', feedback: { _tag: 'BrokenPromise' } })
    expect(accepted.state.tasks.get(secondPart)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'BrokenPromise', promises: [{ text: broken }] },
    })
    expect(accepted.state.tasks.get(firstPart)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'BrokenPromise', promises: [{ text: promises('v1')[1] }] },
    })
    // Each citation keeps the promise text it was raised under.
    expect(accepted.following).toContainEqual(expect.objectContaining({
      key: firstPart, from: 'Done', move: 'back', input: {
        _tag: 'BrokenPromise', promises: [{ text: promises('v1')[1], evidence: other }],
      },
    }))
    expect(accepted.following).toContainEqual(expect.objectContaining({
      key: secondPart, from: 'Done', move: 'back', input: {
        _tag: 'BrokenPromise', promises: [{ text: broken, evidence: quote }],
      },
    }))
    expect(Number(acceptedContract(accepted.state, parentKey)?.number)).toBe(2)
    expect(JSON.stringify(acceptedContract(accepted.state, parentKey)?.value.promises)).toBe(JSON.stringify(replacement))
    expect(JSON.stringify(applicableContract(accepted.state, parent, accepted.state.read)?.value.promises)).toBe(JSON.stringify(replacement))
  })))))

test('B11: accepting a changed contract rechecks every part pinned to the old version', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('recheck'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    const firstPart = TaskKey.make('task:recheck-first')
    project = yield* finishPart(journal, project, firstPart, 'recheck-first.txt')
    const done = project.tasks.get(firstPart)
    if (done?.phase._tag !== 'Done' || done.phase.result._tag !== 'Attempt' ||
        done.phase.result.attempt.contract._tag !== 'Present') throw new Error('Expected a pinned part')
    expect(done.phase.result.attempt.contract.version.acceptedIn)
      .toBe(acceptedContract(project, parentKey)!.acceptedIn)

    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2')
    const rechecked = project.tasks.get(firstPart)?.phase
    if (rechecked?._tag !== 'ReadyToReview' || rechecked.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    const criteria = rechecked.basis.changed.filter((criterion) => criterion._tag === 'Contract')
    expect(criteria.map((criterion) => criterion._tag === 'Contract' ? criterion.text : ''))
      .toEqual([...promises('v2')])
    // The part's Done outcomes never named V1's promises, so nothing is dropped; every
    // current promise is new to its proof.
    expect(rechecked.basis.removed).toEqual([])
    expect(project.tasks.get(TaskKey.make('task:recheck-second'))?.phase).toMatchObject({ _tag: 'Sent' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(project)
  })))))

test('B3: an accepted contract still binds while a newer replacement drafts', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, firstPartition('pending'))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1')
    const before = acceptedContract(project, parentKey)
    const drafted = yield* cliProposal(journal, project, {
      line: 'Proposal', key: ProposalKey.make('proposal:contract-v2'), move: 'open',
      input: { subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' },
        value: { _tag: 'Contract', promises: promises('v2'), basis: { _tag: 'None' } } },
    }, { _tag: 'Staff', session })
    expect(acceptedContract(drafted.state, parentKey)).toEqual(before)
    // The drafting version does not suspend the accepted one: the Parallel part starts.
    const started = yield* beginPart(journal, drafted.state, TaskKey.make('task:pending-first'))
    expect(started.state.tasks.get(TaskKey.make('task:pending-first'))?.phase._tag).toBe('Working')
  })))))
