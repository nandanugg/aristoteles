// Unit tests of `projectRuns` review reconciliation and submission preflight/recovery.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from './bootstrap.ts'
import { projectRuns } from './project-runs.ts'
import { withStaffBrief } from '../words/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { acceptSettings, acceptStaffing, cliProposal, direction, settingsValue, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import {
  Brief, ContractText, Direction, ProposalKey, Rationale, Staff, TaskKey, type Of, type Project,
} from '../../core/schema/project.ts'
import type { Journal } from '../../core/services/project.ts'
import {
  activateTasks, begin, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, send, taskKey, taskLine,
} from '../../src/store/task.probe.ts'

const parentKey = TaskKey.make('task:sample')
const selected = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document',
  summary: { lead: 'Show the evidence', points: ['Each result names its evidence.'] },
  brief: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  ...stagesAndRelations(direction, [{ name: 'Write', role: host.key }]),
  standards: [],
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })
const fixProposal = ProposalKey.make('proposal:fix')
const fixWhy = Rationale.make('The pending fix does not change the result.')
const fixValue = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision 1') })),
  })),
})

const shellProjectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  return yield* activateTasks(journal, staffed, selected)
})

const pendingFixReview = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  let state = (yield* send(journal, active.read)).state
  state = yield* acceptSettings(journal, state, settingsValue(0))
  const working = (yield* begin(journal, state.read)).state
  const task = working.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(working.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
  const assessed = (yield* staffInput(journal, {
    ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why: fixWhy },
  })).state
  const submitted = (yield* cliProposal(journal, assessed, {
    line: 'Proposal', key: fixProposal, move: 'submit',
    input: { subject: { _tag: 'Fix', task: taskKey }, value: fixValue },
  }, { _tag: 'Staff', session })).state
  const proposal = submitted.proposals.get(fixProposal)
  const live = submitted.sessions.get(session.key)
  if (proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
    throw new Error('Expected the fix proposal to wait for a review')
  return (yield* assignProposalReview(journal, proposal, live, submitted.read)).state
})

const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey, host, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.',
        parts: [part('first'), part('second')],
      },
    },
  })).state
})

const pendingContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract' as const, promises: promises(String(proposal)), basis: { _tag: 'None' as const } }
    const subject = { _tag: 'Contract' as const, parent: parentKey }
    const drafted = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff' as const, session })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } },
      { _tag: 'Staff' as const, session })
    const record = submitted.state.proposals.get(proposal)
    if (!record) throw new Error('Missing contract proposal')
    return (yield* assignProposalReview(journal, record, session, submitted.state.read)).state
  })

const runRecords = (dir: string) => {
  const area = join(dir, '.work', 'test', 'project-runs')
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((name) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(name)?.[1]
    return key === undefined ? [] : [{
      key,
      record: JSON.parse(readFileSync(join(area, name), 'utf8')) as {
        _tag: string; queuedIn: number; line: { _tag: string; key: string }
      },
    }]
  })
}

test('an assigned Fix proposal review with no launched child releases and re-assigns one live child on review poll', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    try {
      const state = yield* pendingFixReview(journal)
      const assigned = state.proposals.get(fixProposal)?.phase
      if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
        throw new Error('Expected the committed Fix proposal review')
      const queuedIn = assigned.assignment.queuedIn
      const before = state.read
      expect(runRecords(directory)).toEqual([])
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      const live = runRecords(directory).filter(({ key, record }) =>
        record._tag === 'Review' && record.line._tag === 'Proposal' &&
        record.line.key === fixProposal && record.queuedIn === queuedIn && observeBootstrap(directory, key) === 'live')
      expect(live).toHaveLength(1)
      const appended = (yield* journal.eventsAfter(before)).map((event) => [event.line, event.move])
      expect(appended).toEqual([['Proposal', 'release'], ['Proposal', 'assign']])
      const afterPoll = yield* readOpenProject(journal)
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(runRecords(directory).filter(({ record }) =>
        record._tag === 'Review' && record.queuedIn === queuedIn)).toHaveLength(1)
      expect(yield* journal.eventsAfter(afterPoll.read)).toEqual([])
    } finally {
      Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(directory), 'kill-server'])
    }
  })))), 60_000)

test('an assigned Contract proposal review with no launched child releases and re-assigns one live child on review poll', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    try {
      let state = yield* shellProjectFor(journal)
      state = yield* openParent(journal, state)
      const contractKey = ProposalKey.make('proposal:contract')
      state = yield* pendingContract(journal, state, contractKey)
      const assigned = state.proposals.get(contractKey)?.phase
      if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
        throw new Error('Expected the committed Contract proposal review')
      const queuedIn = assigned.assignment.queuedIn
      const before = state.read
      expect(runRecords(directory)).toEqual([])
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      const live = runRecords(directory).filter(({ key, record }) =>
        record._tag === 'Review' && record.line._tag === 'Proposal' && record.line.key === contractKey &&
        record.queuedIn === queuedIn && observeBootstrap(directory, key) === 'live')
      expect(live).toHaveLength(1)
      const appended = (yield* journal.eventsAfter(before)).map((event) => [event.line, event.move])
      expect(appended).toEqual([['Proposal', 'release'], ['Proposal', 'assign']])
      const afterPoll = yield* readOpenProject(journal)
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(runRecords(directory).filter(({ record }) =>
        record._tag === 'Review' && record.line._tag === 'Proposal' &&
        record.line.key === contractKey && record.queuedIn === queuedIn)).toHaveLength(1)
      expect(yield* journal.eventsAfter(afterPoll.read)).toEqual([])
    } finally {
      Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(directory), 'kill-server'])
    }
  })))), 60_000)
