import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { recordTaskCommands } from '../actions/task.ts'
import { startChild } from '../actions/staff-session.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import {
  ContractText, Direction, LiveSession, ProposalKey, Rationale, StaffKey, StaffSessionKey, TaskKey,
  staffedIn, taskPromptCriteria, type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import {
  open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../../src/store/project.probe.ts'
import { minorRisk, cliProposal, direction, evidence, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../src/store/task.probe.ts'
import { sharedStaffing, maker } from '../../src/store/staff-session.probe.ts'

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

test('after the parent’s replacement contract is accepted, the owner can settle the ContractWrong leaf’s retained result via takeAsIs', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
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
    const raised = (yield* submit(journal, {
      ...line, read: assigned.state.read, move: 'review', input: {
        facts: {
          outcomes: taskPromptCriteria(assigned.state, assigned.state.tasks.get(firstPart)!).map((criterion, index) =>
            ({ _tag: index === 0 ? 'Breaks' as const : 'Holds' as const, criterion, evidence: quote })),
          findings: [],
        },
      },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned.state, line)) }))).state
    const assessed = (yield* staffInput(journal, {
      line: 'Task', key: firstPart, read: raised.read, move: 'assess',
      input: { missed: 'Guidance', why: 'The first promise was wrong, not the part’s work.' },
    })).state
    const replaced = yield* acceptContract(
      journal, assessed, parentKey, ProposalKey.make('proposal:contract-fix'), 'fixed', makerSession,
    )
    const taken = yield* ownerInput(journal, {
      line: 'Task', key: firstPart, read: replaced.read, move: 'takeAsIs',
      input: { why: Rationale.make('The replaced contract no longer promises the broken text.') },
    })
    expect(taken.state.tasks.get(firstPart)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner' } })
  })))))
