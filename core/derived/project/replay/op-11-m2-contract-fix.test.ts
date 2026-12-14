import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { recordTaskCommands } from '../../../actions/task.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { reviewAs } from '../../../../src/store/task.probe.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { sharedStaffing, maker } from '../../../../src/store/staff-session.probe.ts'
import {
  ContractText, Direction, LiveSession, ProposalKey, Rationale, StaffKey, StaffSessionKey, TaskKey,
  acceptedContract, fixDuty, staffedIn, taskPromptCriteria, type Of, type Project,
} from '../../../schema/project.ts'
import { fixKind } from '../../../state/raised.ts'
import { availableSteps } from '../next-step.ts'
import type { Journal } from '../../../services/project.ts'
import {
  open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'

// Brief 11 M2: a leaf that broke a promise cannot draft a contract of its own. The shown
// step belongs to the parent's role and replaces the parent's contract; the accepted
// replacement is the fix, and the owner may then take the retained result as is. Before
// this routing the pipeline was offered DraftFix for a Contract value it can never submit.
const parentKey = TaskKey.make('task:sample')
const firstPart = TaskKey.make('task:contract-fix-first')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
// The parent’s role is the maker; the pipeline is the other staff. The routing is only
// right if the maker, not the pipeline, is shown the contract step.
const makerSession = Schema.decodeUnknownSync(LiveSession)({
  ...session, key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: StaffKey.make('staff:other'),
})

type Part = {
  readonly task: Of<typeof TaskKey>
  readonly name: string
  readonly summary: { readonly lead: string; readonly points: readonly string[] }
  readonly brief: string
  readonly stage: string
  readonly order: { readonly _tag: 'Parallel' }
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
    ...direction, standards: [], ...stagesAndRelations(direction, [...stages.map((name) => ({ name, role: direction.stages[0]!.role })), { name: 'Maker', role: maker.key, reviewer: pipeline.key }]),
  })
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, selected)
  const running = (yield* startWork(journal, active)).state
  return (yield* startSession(journal, running, {
    key: makerSession.key, staff: makerSession.staff, address: makerSession.address, staffedIn: staffedIn(running),
  })).state
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key, maker, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const promises = (version: string) => [
  ContractText.make(`${version}: the first part supplies its result before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change.`),
]
const acceptContract = (
  journal: Journal, project: Project, parent: Of<typeof TaskKey>, proposal: Of<typeof ProposalKey>, version: string,
  writer: LiveSession,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract', promises: promises(version), basis: { _tag: 'None' } }
  const subject = { _tag: 'Contract', parent } as const
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff', session: writer })
  const submitted = yield* cliProposal(journal, drafted.state, {
    ...line, move: 'submit', input: { value, risk: { _tag: 'None' } },
  }, { _tag: 'Staff', session: writer })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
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

test('a leaf’s broken promise is fixed by the parent role’s replacement contract', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, plan(part('contract-fix-first'), part('contract-fix-second')))
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
    project = yield* finishPart(journal, project, firstPart, 'contract-fix-first.txt')

    // V2 changes the promises the finished part executed under, so it rechecks; the
    // reviewer breaks the first promise and the part raises ContractWrong.
    project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2', makerSession)
    // The recheck reads no changed command rule here; commit the empty outcome list.
    project = (yield* recordTaskCommands(journal, firstPart, project.read, [])).state
    const rechecked = project.tasks.get(firstPart)?.phase
    if (rechecked?._tag !== 'Reviewing' || rechecked.basis._tag !== 'Recheck')
      throw new Error('Expected the pinned part to recheck')
    const assigned = yield* startChild(journal, project, firstPart, session, 'Review')
    const line = { line: 'Task', key: firstPart } as const
    const quote = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'contract-fix-first.txt', lines: { first: 1, last: 1 }, text: '7' } } as const
    const raised = yield* submit(journal, {
      ...line, read: assigned.state.read, move: 'review', input: { facts: {
        outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(firstPart)!).map((criterion, index) =>
          ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
        findings: [],
      } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))
    expect(raised.state.tasks.get(firstPart)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { _tag: 'Retained', feedback: { _tag: 'BrokenPromise', promises: [{ text: promises('v2')[0] }] } },
    })

    const assessed = yield* staffInput(journal, {
      line: 'Task', key: firstPart, read: raised.state.read, move: 'assess',
      input: { missed: 'Guidance', why: 'The first promise was wrong, not the part’s work.' },
    })
    // The pipeline cannot write a leaf’s contract, so it is never shown DraftFix; the
    // parent role is shown the Contract step that replaces the parent’s promises.
    expect(fixDuty(assessed.state, assessed.state.tasks.get(firstPart)!)).toBeUndefined()
    expect(fixKind(assessed.state.tasks.get(firstPart)!)).toBeUndefined()
    const makerSteps = availableSteps(assessed.state, makerSession)
    expect(makerSteps.filter((step) => step.subject._tag === 'Task' && step.subject.task.key === firstPart &&
      step.for === 'DraftFix')).toEqual([])
    expect(makerSteps).toContainEqual(expect.objectContaining({
      _tag: 'Available', for: 'Contract',
      subject: { _tag: 'Task', task: assessed.state.tasks.get(firstPart) },
    }))
    // The pipeline staff is not the parent’s role, so it is not offered the contract.
    expect(availableSteps(assessed.state, session).filter((step) =>
      step.subject._tag === 'Task' && step.subject.task.key === firstPart && step.for === 'Contract'))
      .toEqual([])

    // The offered step is possible: the parent role drafts and submits the replacement.
    const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
    const replacement = promises('fixed')
    const value = { _tag: 'Contract' as const, promises: replacement, basis: { _tag: 'None' as const } }
    const opened = yield* cliProposal(journal, assessed.state, {
      ...proposalLine, move: 'open', input: {
        subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value,
      },
    }, { _tag: 'Staff', session: makerSession })
    const submitted = yield* cliProposal(journal, opened.state, {
      ...proposalLine, move: 'submit', input: { value, risk: { _tag: 'None' } },
    }, { _tag: 'Staff', session: makerSession })
    const proposal = submitted.state.proposals.get(proposalLine.key)
    if (!proposal) throw new Error('Missing replacement contract')
    const review = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const phase = review.state.proposals.get(proposalLine.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
    const accepted = yield* cliProposal(journal, review.state, {
      ...proposalLine, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session, ...proposalLine, queuedIn: phase.assignment.queuedIn })

    expect(accepted.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Accepted')
    expect(JSON.stringify(acceptedContract(accepted.state, parentKey)?.value.promises)).toBe(JSON.stringify(replacement))
    // The replacement no longer names the broken promise, so the fix step is spent.
    expect(availableSteps(accepted.state, makerSession).filter((step) =>
      step.subject._tag === 'Task' && step.subject.task.key === firstPart && step.for === 'Contract'))
      .toEqual([])

    // The contract was the fault, so the owner may settle the retained result as is.
    const taken = yield* ownerInput(journal, {
      line: 'Task', key: firstPart, read: accepted.state.read, move: 'takeAsIs',
      input: { why: Rationale.make('The replaced contract no longer promises the broken text.') },
    })
    expect(taken.state.tasks.get(firstPart)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner' } })
  })))))
