import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { recordTaskCommands } from '../../actions/task.ts'
import { startChild } from '../../actions/staff-session.ts'
import { Authority, submit } from '../../actions/project.ts'
import { assignProposalReview } from '../../actions/proposal.ts'
import {
  ContractText, Direction, LiveSession, ProposalKey, StaffKey, StaffSessionKey, TaskKey,
  acceptedContract, fixDuty, staffedIn, taskPromptCriteria, type Of, type Project,
} from '../../schema/project.ts'
import { fixKind } from '../../state/raised.ts'
import { availableSteps } from './next-step.ts'
import type { Journal } from '../../services/project.ts'
import {
  open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../../../src/store/project.probe.ts'
import { minorRisk, cliProposal, direction, evidence, stagesAndRelations } from '../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../src/store/task.probe.ts'
import { sharedStaffing, maker } from '../../../src/store/staff-session.probe.ts'

const parentKey = TaskKey.make('task:sample')
const firstPart = TaskKey.make('task:contract-fix-first')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const makerSession = Schema.decodeUnknownSync(LiveSession)({
  ...session, key: StaffSessionKey.make('session:' + '2'.repeat(32)), staff: StaffKey.make('staff:other'),
})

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
    ...stagesAndRelations(direction, [
      ...stages.map((name) => ({ name, role: direction.stages[0]!.role })),
      { name: 'Maker', role: maker.key, reviewer: pipeline.key },
    ]),
  })
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, selected)
  return (yield* startSession(journal, active, {
    key: makerSession.key, staff: makerSession.staff, address: makerSession.address, staffedIn: staffedIn(active),
  })).state
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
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
    ...line, move: 'submit', input: { value },
  }, { _tag: 'Staff', session: writer })
  const proposalRecord = submitted.state.proposals.get(proposal)
  if (!proposalRecord) throw new Error('Missing contract proposal')
  const assigned = yield* assignProposalReview(journal, proposalRecord, session, submitted.state.read)
  const phase = assigned.state.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
  return (yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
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
      ...line, read: reviewer.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed(reviewAs(reviewer.state, line)),
    }))).state
  })
const raiseContractWrong = (journal: Journal) => Effect.gen(function* () {
  let project = yield* projectFor(journal)
  project = yield* openParent(journal, project, parentKey, plan(part('contract-fix-first'), part('contract-fix-second')))
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v1'), 'v1', makerSession)
  project = yield* finishPart(journal, project, firstPart, 'contract-fix-first.txt')
  project = yield* acceptContract(journal, project, parentKey, ProposalKey.make('proposal:contract-v2'), 'v2', makerSession)
  project = (yield* recordTaskCommands(journal, firstPart, project.read, [])).state
  const rechecked = project.tasks.get(firstPart)?.phase
  if (rechecked?._tag !== 'Reviewing' || rechecked.basis._tag !== 'Recheck')
    throw new Error('Expected the pinned part to recheck')
  const assigned = yield* startChild(journal, project, firstPart, session, 'Review')
  const line = { line: 'Task', key: firstPart } as const
  const quote = {
    source: { _tag: 'None' as const },
    observed: { _tag: 'Quote', file: 'contract-fix-first.txt', lines: { first: 1, last: 1 }, text: '7' },
  } as const
  return (yield* submit(journal, {
    ...line, read: assigned.state.read, move: 'review', input: {
      findings: {
        outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(firstPart)!).map((criterion, index) =>
          ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
        notes: [],
      },
    },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
})
const assessGuidance = (journal: Journal, project: Project) =>
  staffInput(journal, {
    line: 'Task', key: firstPart, read: project.read, move: 'assess',
    input: { missed: 'Guidance', why: 'The first promise was wrong, not the part’s work.' },
  })

test('after a ContractWrong leaf is assessed as Guidance, fixDuty and fixKind are undefined and availableSteps offers Contract to the parent role session rather than DraftFix or Contract to the pipeline session', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseContractWrong(journal)
    const assessed = yield* assessGuidance(journal, raised)
    const leaf = assessed.state.tasks.get(firstPart)!
    expect(fixDuty(assessed.state, leaf)).toBeUndefined()
    expect(fixKind(leaf)).toBeUndefined()
    const makerSteps = availableSteps(assessed.state, makerSession)
    expect(makerSteps.filter((step) =>
      step.subject._tag === 'Task' && step.subject.task.key === firstPart && step.for === 'DraftFix'))
      .toEqual([])
    expect(makerSteps).toContainEqual(expect.objectContaining({
      _tag: 'Available', for: 'Contract', subject: { _tag: 'Task', task: leaf },
    }))
    const pipelineSteps = availableSteps(assessed.state, session)
    expect(pipelineSteps.filter((step) =>
      step.subject._tag === 'Task' && step.subject.task.key === firstPart &&
      (step.for === 'DraftFix' || step.for === 'Contract')))
      .toEqual([])
  })))))

test('accepting a replacement Contract proposal whose promises no longer name the broken promise updates acceptedContract and clears the Contract fix step from availableSteps', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseContractWrong(journal)
    const assessed = (yield* assessGuidance(journal, raised)).state
    const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
    const replacement = promises('fixed')
    const value = { _tag: 'Contract' as const, promises: replacement, basis: { _tag: 'None' as const } }
    const opened = yield* cliProposal(journal, assessed, {
      ...proposalLine, move: 'open', input: {
        subject: { _tag: 'Contract', parent: parentKey }, previous: { _tag: 'None' }, value,
      },
    }, { _tag: 'Staff', session: makerSession })
    const submitted = yield* cliProposal(journal, opened.state, {
      ...proposalLine, move: 'submit', input: { value },
    }, { _tag: 'Staff', session: makerSession })
    const proposal = submitted.state.proposals.get(proposalLine.key)
    if (!proposal) throw new Error('Missing replacement contract')
    const review = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    const phase = review.state.proposals.get(proposalLine.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
    const accepted = yield* cliProposal(journal, review.state, {
      ...proposalLine, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
    }, { _tag: 'Review', session, ...proposalLine, queuedIn: phase.assignment.queuedIn })

    expect(accepted.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Accepted')
    expect(JSON.stringify(acceptedContract(accepted.state, parentKey)?.value.promises)).toBe(JSON.stringify(replacement))
    expect(availableSteps(accepted.state, makerSession).filter((step) =>
      step.subject._tag === 'Task' && step.subject.task.key === firstPart && step.for === 'Contract'))
      .toEqual([])
  })))))
