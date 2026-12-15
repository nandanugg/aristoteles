import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { minorRisk, acceptSettings, acceptStaffing, cliProposal, evidence, settingsValue, stagesAndRelations, direction } from '../../../../src/store/proposal.probe.ts'
import { Authority, CommitSubmission, submit, type AuthenticatedActor } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { assignTaskReview } from '../../../actions/task-review.ts'
import {
  ContractText, Direction, Brief, ProposalKey, Rationale, TaskKey, taskPromptCriteria,
  type Of, type Project,
  Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import {
  activateTasks, begin, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, send,
  taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'

// Brief 5 M2 / review 1 R3 rows 2 and 9. acceptanceRestart replays the confirmed stop whose
// append never landed: the restart gives the same assignment exactly one child, appends
// nothing, and the retried acceptance and its review complete on V3. durableLaunch replays
// an orphan launch and an assignment whose child never launched.

const parentKey = TaskKey.make('task:sample')
const first = TaskKey.make('task:first')
const selected = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document', summary: { lead: 'Show the evidence', points: ['Each result names its evidence.'] },
  brief: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  ...stagesAndRelations(direction, [{ name: 'Write', role: host.key }]),
  standards: [],
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })
const shellProjectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, selected)
  return active
})
const fixProposal = ProposalKey.make('proposal:fix')
const fixWhy = Rationale.make('The pending fix does not change the result.')
const fixValue = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision 1') })),
  })),
})
const workingFix = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  let state = active
  state = (yield* send(journal, state.read)).state
  state = yield* acceptSettings(journal, state, settingsValue(0))
  return (yield* begin(journal, state.read)).state
})
const pendingFixReview = (journal: Journal) => Effect.gen(function* () {
  const project = yield* workingFix(journal)
  const task = project.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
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
  const reviewed = (yield* assignProposalReview(journal, proposal, live, submitted.read)).state
  const phase = reviewed.proposals.get(fixProposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned fix review')
  return { state: reviewed, queuedIn: phase.assignment.queuedIn }
})
const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey, host, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: {
      why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.',
      parts: [part('first'), part('second')],
    } },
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
const reviewContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) => {
  const phase = project.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the contract review')
  return cliProposal(journal, project, {
    read: project.read, line: 'Proposal', key: proposal, move: 'review', input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })
}
const approve = (journal: Journal, project: Project, key: string) => Effect.gen(function* () {
  const proposal = ProposalKey.make('proposal:' + key)
  const pending = yield* pendingContract(journal, project, proposal)
  return (yield* reviewContract(journal, pending, proposal)).state
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: { attempt: 1, answer: 'Checked result', files: [{ path: 'first.txt',
      image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, session, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key })) }))).state
})
const launchRun = (dir: string, _journal: Journal, _path: string, key: string, record: object) => {
  const area = join(dir, '.work', 'test', 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, key + '.json'), JSON.stringify(record))
  const socket = bootstrapSocket(dir)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', socket, ...args])
  for (const name of ['boot-' + key, 'boot-' + session.key.slice('session:'.length)]) {
    if (mux('has-session', '-t', '=' + name).exitCode === 0) continue
    const running = mux('new-session', '-d', '-s', name, 'sleep 90')
    if (running.exitCode !== 0) throw new Error('Could not start the fake pane ' + name)
  }
  return { mux, area }
}
const runArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-runs')
const stopArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-stops')
const token = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const reviewRun = (run: string, queuedIn: number, line: object) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)), queuedIn, line,
})
const runRecords = (dir: string, journal: Journal, path: string) => {
  const area = runArea(dir, journal, path)
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((name) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(name)?.[1]
    return key === undefined ? [] : [{ key, record: JSON.parse(readFileSync(join(area, name), 'utf8')) as {
      _tag: string; queuedIn: number; line: { _tag: string; key: string }
    } }]
  })
}
const taskRuns = (dir: string, journal: Journal, path: string, queuedIn: number) =>
  runRecords(dir, journal, path).filter(({ record }) => record._tag === 'Review' &&
    record.line._tag === 'Task' && record.line.key === first && record.queuedIn === queuedIn)
const liveTaskRuns = (dir: string, journal: Journal, path: string, queuedIn: number) =>
  taskRuns(dir, journal, path, queuedIn).filter(({ key }) => observeBootstrap(dir, key) === 'live')
const untilLiveTaskRun = (dir: string, journal: Journal, path: string, queuedIn: number) => Effect.gen(function* () {
  for (let index = 0; index < 80; index++) {
    const live = liveTaskRuns(dir, journal, path, queuedIn)
    if (live.length) return live
    yield* Effect.promise(() => Bun.sleep(25))
  }
  throw new Error('Timed out waiting for the replacement task child')
})
const submitThrough = (journal: Journal, runs: ReturnType<typeof projectRuns>, input: unknown,
  actor: AuthenticatedActor) =>
  submit(journal, input).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(actor) }),
    Effect.provideService(CommitSubmission, runs.commitSubmission),
  )
const reviewFacts = (project: Project, key: Of<typeof TaskKey>) => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  return {
    outcomes: taskPromptCriteria(project, task).map((criterion) => ({
      _tag: 'Holds' as const, criterion,
      evidence: { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file: 'first.txt', text: '7', lines: { first: 1, last: 1 } } },
    })),
    findings: [],
  }
}

test('acceptanceRestart replaces one child, appends nothing, and retries acceptance on V3', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* approve(journal, state, 'v1')
    state = yield* finishPart(journal, state, first)
    state = yield* approve(journal, state, 'v2')
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    state = (yield* startChild(journal, state, first, session, 'Review')).state
    const assigned = state.tasks.get(first)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck')
    state = yield* pendingContract(journal, state, ProposalKey.make('proposal:v3'))
    const pending = state.proposals.get(ProposalKey.make('proposal:v3'))
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the v3 contract review')
    const childRun = '7'.repeat(32)
    const launched = launchRun(directory, journal, path, childRun, reviewRun(childRun, assigned.assignment.queuedIn,
      { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, journal, path, proposalRun, reviewRun(proposalRun, pending.phase.assignment.queuedIn,
      { _tag: 'Proposal', key: pending.key }))
    const db = new Database(join(path, 'journal.db'))
    try {
      // The stop is confirmed and its record removed; the process then dies before the append.
      launched.mux('kill-session', '-t', '=boot-' + childRun)
      unlinkSync(join(launched.area, childRun + '.json'))
      chmodSync(launched.area, 0o500)
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      const before = state.read
      const actor = { _tag: 'Review' as const, session, line: 'Proposal' as const, key: pending.key,
        queuedIn: pending.phase.assignment.queuedIn }
      const failed = yield* Effect.result(submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief), {
        read: before, line: 'Proposal', key: pending.key, move: 'review',
        input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
      }, actor))
      expect(failed._tag).toBe('Failure')
      expect(yield* journal.eventsAfter(before)).toEqual([])
      expect(readdirSync(stopArea(directory, journal, path))).toHaveLength(1)
      // A restart replaces exactly one child and appends no release and no back.
      db.exec('DROP TRIGGER interrupted')
      chmodSync(launched.area, 0o700)
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      const replacement = yield* untilLiveTaskRun(directory, journal, path, assigned.assignment.queuedIn)
      expect(replacement).toHaveLength(1)
      expect(replacement[0]!.key).not.toBe(childRun)
      const afterRestart = yield* readOpenProject(journal)
      expect(afterRestart.read).toBe(before)
      expect(afterRestart.tasks.get(first)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: assigned.assignment.queuedIn },
      })
      // A second reconcile opens no second child and appends nothing.
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(liveTaskRuns(directory, journal, path, assigned.assignment.queuedIn)).toHaveLength(1)
      expect(yield* journal.eventsAfter(before)).toEqual([])
      // The retried acceptance commits once, releases once, and never appends a recheck before it.
      const accepted = yield* submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief), {
        read: before, line: 'Proposal', key: pending.key, move: 'review',
        input: { facts: evidence('Holds', 'Contract'), risk: minorRisk },
      }, actor)
      const appended = (yield* journal.eventsAfter(before)).map((event) => [event.line, event.move])
      expect(appended).toEqual([['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck']])
      expect(appended.filter(([, move]) => move === 'release')).toHaveLength(1)
      expect(appended.filter(([, move]) => move === 'recheck')).toHaveLength(1)
      expect(appended.findIndex(([, move]) => move === 'recheck'))
        .toBeGreaterThan(appended.findIndex(([, move]) => move === 'release'))
      // The released review records its empty command list, then takes its one fresh child
      // and completes on V3.
      const queued = (yield* recordTaskCommands(journal, first, accepted.state.read, [])).state
      const waiting = queued.tasks.get(first)?.phase
      if (waiting?._tag !== 'Reviewing' || waiting.assignment._tag !== 'Waiting')
        throw new Error('Expected the released recheck')
      const dispatched = yield* startChild(journal, queued, first, session, 'Review')
      const reviewing = dispatched.state.tasks.get(first)?.phase
      if (reviewing?._tag !== 'Reviewing' || reviewing.assignment._tag !== 'Assigned')
        throw new Error('Expected the fresh recheck child')
      const done = yield* submit(journal, {
        read: dispatched.state.read, line: 'Task', key: first, move: 'review',
        input: { facts: reviewFacts(dispatched.state, first) },
      }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({
        _tag: 'Review' as const, session, line: 'Task' as const, key: first,
        queuedIn: reviewing.assignment.queuedIn,
      }) }))
      expect(done.state.tasks.get(first)?.phase._tag).toBe('Done')
    } finally {
      chmodSync(launched.area, 0o700)
      db.close()
      launched.mux('kill-server')
    }
  })))), 60_000)

// R3 row 9 / durableLaunch, orphan launch: a live child with no committed assignment is
// stopped on restart, its review stays Waiting, and no event is appended.
test('durableLaunch stops an orphan child and keeps its review Waiting', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    // One root task goes to a waiting review through the real work path.
    state = (yield* send(journal, state.read)).state
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: parentKey, move: 'next', input: {} })).state
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: parentKey, move: 'next', input: {
      attempt: 1, answer: 'Checked result',
      files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } })).state
    state = (yield* recordTaskCommands(journal, parentKey, state.read, [])).state
    const waiting = state.tasks.get(parentKey)?.phase
    if (waiting?._tag !== 'Reviewing' || waiting.assignment._tag !== 'Waiting')
      throw new Error('Expected a waiting review')
    // A child was launched under a token no journal assignment names.
    const orphanRun = '4'.repeat(32)
    const launched = launchRun(directory, journal, path, orphanRun, reviewRun(orphanRun,
      waiting.assignment.queuedIn + 1, { _tag: 'Task', key: parentKey }))
    try {
      const before = yield* readOpenProject(journal)
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(observeBootstrap(directory, orphanRun)).not.toBe('live')
      expect(existsSync(join(launched.area, orphanRun + '.json'))).toBe(false)
      expect(yield* journal.eventsAfter(before.read)).toEqual([])
      expect((yield* readOpenProject(journal)).tasks.get(parentKey)?.phase).toEqual(
        before.tasks.get(parentKey)?.phase)
      expect((yield* readOpenProject(journal)).tasks.get(parentKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: waiting.assignment.queuedIn },
      })
    } finally { launched.mux('kill-server') }
  })))), 60_000)

// R3 row 9 / durableLaunch, lost launch: an assigned proposal review with no child is
// released and reopened by the next poll, exactly once.
test('durableLaunch gives an assigned proposal review exactly one child on the next poll', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* pendingFixReview(journal)
    const state = fixture.state
    const assigned = state.proposals.get(fixProposal)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the committed proposal review')
    const queuedIn = assigned.assignment.queuedIn
    const before = state.read
    // The assignment committed but its child never launched.
    expect(runRecords(directory, journal, path)).toEqual([])
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    const live = runRecords(directory, journal, path).filter(({ key, record }) =>
      record._tag === 'Review' && record.line._tag === 'Proposal' &&
      record.line.key === fixProposal && record.queuedIn === queuedIn && observeBootstrap(directory, key) === 'live')
    expect(live).toHaveLength(1)
    const appended = (yield* journal.eventsAfter(before)).map((event) => [event.line, event.move])
    expect(appended).toEqual([['Proposal', 'release'], ['Proposal', 'assign']])
    // A second poll finds the live child and appends nothing.
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    expect(runRecords(directory, journal, path).filter(({ record }) =>
      record._tag === 'Review' && record.queuedIn === queuedIn)).toHaveLength(1)
    expect(yield* journal.eventsAfter((yield* readOpenProject(journal)).read)).toEqual([])
  })))), 60_000)

// R3 row 9 / durableLaunch, contract proposal: the contract's parent is the review subject,
// so an assigned contract review whose child never launched is released and reopened by one
// poll, exactly once.
test('durableLaunch gives an assigned contract proposal review exactly one child on the next poll', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    state = yield* openParent(journal, state)
    const contractKey = ProposalKey.make('proposal:contract')
    state = yield* pendingContract(journal, state, contractKey)
    const assigned = state.proposals.get(contractKey)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the committed contract review')
    const queuedIn = assigned.assignment.queuedIn
    const before = state.read
    // The assignment committed but its child never launched.
    expect(runRecords(directory, journal, path)).toEqual([])
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    const live = runRecords(directory, journal, path).filter(({ key, record }) =>
      record._tag === 'Review' && record.line._tag === 'Proposal' && record.line.key === contractKey &&
      record.queuedIn === queuedIn && observeBootstrap(directory, key) === 'live')
    expect(live).toHaveLength(1)
    const appended = (yield* journal.eventsAfter(before)).map((event) => [event.line, event.move])
    expect(appended).toEqual([['Proposal', 'release'], ['Proposal', 'assign']])
    // A second poll finds the live child and appends nothing.
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    expect(runRecords(directory, journal, path).filter(({ record }) =>
      record._tag === 'Review' && record.line._tag === 'Proposal' &&
      record.line.key === contractKey && record.queuedIn === queuedIn)).toHaveLength(1)
    expect(yield* journal.eventsAfter((yield* readOpenProject(journal)).read)).toEqual([])
  })))), 60_000)

// R3 row 9 / durableLaunch, task review: an assignment whose child never launched is given
// exactly one child by the next poll, so `work wait` never strands an Assigned review.
test('durableLaunch gives an assigned task review exactly one child on the next poll', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    state = (yield* send(journal, state.read)).state
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: parentKey, move: 'next', input: {} })).state
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key: parentKey, move: 'next', input: {
      attempt: 1, answer: 'Checked result',
      files: [{ path: 'first.txt', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } })).state
    state = (yield* recordTaskCommands(journal, parentKey, state.read, [])).state
    const waiting = state.tasks.get(parentKey)?.phase
    if (waiting?._tag !== 'Reviewing' || waiting.assignment._tag !== 'Waiting')
      throw new Error('Expected a waiting review')
    // The assignment commits; the provider child it should have launched never starts.
    const assigned = (yield* assignTaskReview(journal, state, parentKey, session)).state
    const phase = assigned.tasks.get(parentKey)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the committed task review')
    const queuedIn = phase.assignment.queuedIn
    const before = assigned.read
    expect(runRecords(directory, journal, path)).toEqual([])
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    const live = runRecords(directory, journal, path).filter(({ key, record }) =>
      record._tag === 'Review' && record.line._tag === 'Task' && record.line.key === parentKey &&
      record.queuedIn === queuedIn && observeBootstrap(directory, key) === 'live')
    expect(live).toHaveLength(1)
    // The assignment is kept whole: no release, no new basis, no event appended.
    const reopened = yield* readOpenProject(journal)
    expect(reopened.read).toBe(before)
    expect(reopened.tasks.get(parentKey)?.phase).toEqual(phase)
    // A second poll finds the live child and opens no second one.
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    expect(runRecords(directory, journal, path).filter(({ record }) =>
      record._tag === 'Review' && record.line._tag === 'Task' &&
      record.line.key === parentKey && record.queuedIn === queuedIn)).toHaveLength(1)
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))), 60_000)
