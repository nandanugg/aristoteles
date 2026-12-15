import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { open, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, evidence, majorRisk, minorRisk, settingsValue } from '../../src/store/proposal.probe.ts'
import {
  commandOutcomes, promptDirection, reportReview, resultInput, taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { startChild } from '../actions/staff-session.ts'
import {
  Brief, Direction, ModelName, ProposalEvent, ProposalKey, Rationale, StaffingPlan,
  copyProjectGuidance, staffingVersion, type Project,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { noHistory } from './history.ts'
import { applyProposalMove } from './proposal.ts'

const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const why = Rationale.make('The review evidence identifies the cause.')

const fixDirection = (revision: number) => Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision ' + revision) })),
  })),
})

const fixStaffing = (project: Project) => {
  const version = staffingVersion(project)
  if (version?.value._tag !== 'Staffing') throw new Error('Expected accepted staffing')
  const plan = version.value
  const staff = new Map([...plan.staff].map(([key, row]) => [key, { ...row, model: ModelName.make('stronger-model') }]))
  return { _tag: 'Staffing', ...Schema.encodeSync(StaffingPlan)({ staff, subscriptions: plan.subscriptions }) } as const
}

const assessedGuidanceTask = (journal: Journal) => Effect.gen(function* () {
  const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
  const task = working.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(working.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
  return (yield* staffInput(journal, { ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why } })).state
})

const assignedFixReview = (journal: Journal) => Effect.gen(function* () {
  const assessed = yield* assessedGuidanceTask(journal)
  const submitted = (yield* cliProposal(journal, assessed, {
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
  }, byPipeline)).state
  const draft = submitted.proposals.get(proposalLine.key)
  const live = submitted.sessions.get(session.key)
  if (!draft || draft.phase._tag !== 'Reviewing' || draft.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
    throw new Error('Expected the waiting fix review')
  const assigned = yield* assignProposalReview(journal, draft, live, submitted.read)
  const phase = assigned.state.proposals.get(proposalLine.key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned fix review')
  return { state: assigned.state, live, queuedIn: phase.assignment.queuedIn }
})

test('submitting a fix whose value kind mismatches the task assessment is refused WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* assessedGuidanceTask(journal)
    const wrongKind = yield* Effect.result(cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixStaffing(assessed) },
    }, byPipeline))
    expect(Result.getOrThrow(Result.flip(wrongKind)).code).toBe('WrongMove')
    expect(yield* journal.eventsAfter(assessed.read)).toEqual([])
  })))))

test('submitting a leaf direction fix that rewrites the direction brief is refused InvalidInput', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const assessed = yield* assessedGuidanceTask(journal)
    const wrongTier = yield* Effect.result(cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit',
      input: { subject: { _tag: 'Fix', task: taskKey }, value: { ...fixDirection(1), brief: 'Changed the whole direction.' } },
    }, byPipeline))
    expect(Result.getOrThrow(Result.flip(wrongTier)).code).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(assessed.read)).toEqual([])
  })))))

test('a fix review reporting Breaks returns the proposal to Drafting with review feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, queuedIn } = yield* assignedFixReview(journal)
    const returned = yield* cliProposal(journal, state, {
      ...proposalLine, move: 'review',
      input: { facts: evidence('Breaks', 'Direction'), risk: majorRisk('The fix does not hold.') },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn })
    expect(returned.state.proposals.get(proposalLine.key)?.phase).toMatchObject({
      _tag: 'Drafting', feedback: { _tag: 'Review' },
    })
  })))))

test('a fix returned by review may be resubmitted directly to Reviewing', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, queuedIn } = yield* assignedFixReview(journal)
    const returned = yield* cliProposal(journal, state, {
      ...proposalLine, move: 'review',
      input: { facts: evidence('Breaks', 'Direction'), risk: majorRisk('The fix does not hold.') },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn })
    const again = yield* cliProposal(journal, returned.state, {
      ...proposalLine, move: 'submit', input: { value: fixDirection(2) },
    }, byPipeline)
    expect(again.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a Minor fix review is refused WrongMove when its task left Assessed', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live, queuedIn } = yield* assignedFixReview(journal)
    const task = state.tasks.get(taskKey)
    if (task?.phase._tag !== 'Raised') throw new Error('Expected the raised task')
    const obsoleteState = copyProjectGuidance(state, {
      ...state,
      tasks: new Map(state.tasks).set(taskKey,
        { ...task, phase: { ...task.phase, fix: { _tag: 'Unassessed' as const } } } as typeof task),
    })
    const event = Schema.decodeUnknownSync(ProposalEvent)({
      line: 'Proposal', key: proposalLine.key, from: 'Reviewing', move: 'next',
      input: { facts: evidence('Holds', 'Direction'), risk: minorRisk, queuedIn },
      actor: { _tag: 'Session', key: live.key },
      number: obsoleteState.read + 1, read: obsoleteState.read, at: new Date().toISOString(),
    })
    const snapshot = journalGuidance(journal).snapshot()
    const reviewed = applyProposalMove(obsoleteState, event, { ...noHistory, guidance: snapshot, snapshot })
    expect(reviewed).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect(obsoleteState.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))
