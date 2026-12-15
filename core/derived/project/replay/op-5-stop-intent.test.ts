import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap, stopBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptSettings, acceptStaffing, cliProposal, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { Authority, CommitSubmission, submit } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  Direction, Brief, ProposalKey, Rationale, ReadPosition,
  Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, promptDirection, reportReview, resultInput, send, taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'

// Brief 5 C4 / review 1 finding 3.1: the drop and take-as-is stop path must write the same
// durable stop intent an acceptance writes before it stops the pending fix review's child.
// A crash between the stop and the append leaves the intent; a restart either gives the
// proposal review exactly one fresh child or completes the move, never a stranded Assigned
// review. Finding 3.2: a record that outlived its ended pane must not abort reconciliation
// before the intent loop.

const proposalKey = ProposalKey.make('proposal:fix')
const proposalLine = { line: 'Proposal', key: proposalKey } as const
const why = Rationale.make('The pending fix does not change the result.')
const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })
const fixValue = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision 1') })),
  })),
})

// The real provider launches through the staff template, so the recovery below must spawn a
// pane through the shipped run path, not just rewrite a record.
const shellProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  return active
})
const working = (journal: Journal) => Effect.gen(function* () {
  const project = yield* shellProject(journal)
  const sent = yield* send(journal, project.read)
  const configured = yield* acceptSettings(journal, sent.state, settingsValue(0))
  return (yield* begin(journal, configured.read)).state
})
// A started task raised by a Breaks review, assessed, and given a fix proposal whose review
// child is assigned but has not reported yet.
const pendingFixReview = (journal: Journal) => Effect.gen(function* () {
  const project = yield* working(journal)
  const task = project.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  const raised = (yield* reportReview(journal, assigned, 'Breaks')).state
  const assessed = (yield* staffInput(journal, {
    ...taskLine, move: 'assess', read: raised.read, input: { missed: 'Guidance', why },
  })).state
  const submitted = (yield* cliProposal(journal, assessed, {
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixValue },
  }, { _tag: 'Staff', session })).state
  const proposal = submitted.proposals.get(proposalKey)
  const live = submitted.sessions.get(session.key)
  if (proposal?.phase._tag !== 'Reviewing' || proposal.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
    throw new Error('Expected the fix proposal to wait for a review')
  const reviewed = (yield* assignProposalReview(journal, proposal, live, submitted.read)).state
  const phase = reviewed.proposals.get(proposalKey)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned fix review')
  return { state: reviewed, queuedIn: phase.assignment.queuedIn }
})

const token = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const reviewRecord = (run: string, queuedIn: number, line: object) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)), queuedIn, line,
})
const runArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-runs')
const stopArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-stops')
const boot = (dir: string, key: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  const started = mux('new-session', '-d', '-s', 'boot-' + key, 'sleep 90')
  if (started.exitCode !== 0) throw new Error('Could not start the fake pane ' + key)
  return mux
}
const records = (dir: string, journal: Journal, path: string) => {
  const area = runArea(dir, journal, path)
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((name) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(name)?.[1]
    return key === undefined ? [] : [{ key, record: JSON.parse(readFileSync(join(area, name), 'utf8')) as {
      _tag: string; queuedIn: number; line: { _tag: string; key: string }
    } }]
  })
}
const proposalRuns = (dir: string, journal: Journal, path: string, queuedIn: number) =>
  records(dir, journal, path).filter(({ record }) => record._tag === 'Review' &&
    record.line._tag === 'Proposal' && record.line.key === proposalKey && record.queuedIn === queuedIn)
const liveProposalRuns = (dir: string, journal: Journal, path: string, queuedIn: number) =>
  proposalRuns(dir, journal, path, queuedIn).filter(({ key }) => observeBootstrap(dir, key) !== 'ended')
const untilLiveRun = (dir: string, journal: Journal, path: string, queuedIn: number) => Effect.gen(function* () {
  for (let index = 0; index < 80; index++) {
    const live = liveProposalRuns(dir, journal, path, queuedIn)
    if (live.length) return live
    yield* Effect.promise(() => Bun.sleep(50))
  }
  throw new Error('Timed out waiting for the recovered proposal child')
})
const submitThrough = (journal: Journal, runs: ReturnType<typeof projectRuns>, input: unknown) =>
  submit(journal, input).pipe(
    Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Human', actor: { _tag: 'Human' } } as const),
    }),
    Effect.provideService(CommitSubmission, runs.commitSubmission),
  )
const dropInput = (read: number) => ({
  read, line: 'Task', key: taskKey, move: 'drop',
  input: { why, found: { _tag: 'Partly' as const, evidence: [artifactQuote] } },
})
const takeAsIsInput = (read: number) => ({ read, line: 'Task', key: taskKey, move: 'takeAsIs', input: { why } })

test('a drop stop keeps its intent and restores the proposal review after a failed stop', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* pendingFixReview(journal)
    const reviewed = fixture.state
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn,
      { _tag: 'Proposal', key: proposalKey })))
    const mux = boot(directory, runKey)
    try {
      // The record cannot be unlinked, so the stop fails after the pane ends: the intent must
      // already be on disk and the append must not run.
      chmodSync(area, 0o500)
      const failed = yield* Effect.result(submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief),
        dropInput(reviewed.read)))
      chmodSync(area, 0o700)
      expect(failed._tag).toBe('Failure')
      expect(observeBootstrap(directory, runKey)).toBe('ended')
      expect(existsSync(join(area, runKey + '.json'))).toBe(true)
      expect(yield* journal.eventsAfter(reviewed.read)).toEqual([])
      expect(readdirSync(stopArea(directory, journal, path))).toHaveLength(1)
      // The proposal review still owns the assignment, so the owner can reclaim it.
      expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned' },
      })
      // A fresh adapter reconciles the intent and gives the same assignment exactly one child.
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      const recovered = yield* untilLiveRun(directory, journal, path, fixture.queuedIn)
      expect(recovered).toHaveLength(1)
      expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned' },
      })
      // A stale intent whose child is already live starts no second child.
      writeFileSync(join(stopArea(directory, journal, path), 'stop-' + 'a'.repeat(32) + '.json'), JSON.stringify({
        session: { _tag: 'Session', key: session.key }, queuedIn: fixture.queuedIn,
        line: { _tag: 'Task', key: taskKey },
      }))
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      expect(liveProposalRuns(directory, journal, path, fixture.queuedIn)).toHaveLength(1)
      // The owner's retry runs the move with the recovered child and lands in one append.
      const retried = yield* submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief),
        dropInput(reviewed.read))
      expect(retried.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Dropped' })
      expect(retried.state.proposals.get(proposalKey)?.phase).toEqual({ _tag: 'Removed' })
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      expect(existsSync(join(area, recovered[0]!.key + '.json'))).toBe(false)
    } finally { chmodSync(area, 0o700); mux('kill-server') }
  })))), 60_000)

test('a refused drop stops nothing and writes no stop intent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* pendingFixReview(journal)
    const reviewed = fixture.state
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn,
      { _tag: 'Proposal', key: proposalKey })))
    const mux = boot(directory, runKey)
    try {
      // A read before the collected case is refused by the preview, before any stop.
      const refused = yield* Effect.result(submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief),
        { ...dropInput(ReadPosition.make(Number(reviewed.read) - 1)) }))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
      expect(yield* journal.eventsAfter(reviewed.read)).toEqual([])
      expect(existsSync(stopArea(directory, journal, path))).toBe(false)
      expect(observeBootstrap(directory, runKey)).toBe('live')
      expect(existsSync(join(area, runKey + '.json'))).toBe(true)
      expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned' },
      })
    } finally { mux('kill-server') }
  })))), 60_000)

test('a take-as-is stop survives a failed append and completes on the retry', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* pendingFixReview(journal)
    const reviewed = fixture.state
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn,
      { _tag: 'Proposal', key: proposalKey })))
    const mux = boot(directory, runKey)
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      const failed = yield* Effect.result(submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief),
        takeAsIsInput(reviewed.read)))
      expect(failed._tag).toBe('Failure')
      // The child stopped and its record went with it; the intent survived the failed append.
      expect(observeBootstrap(directory, runKey)).toBe('ended')
      expect(existsSync(join(area, runKey + '.json'))).toBe(false)
      expect(yield* journal.eventsAfter(reviewed.read)).toEqual([])
      expect(readdirSync(stopArea(directory, journal, path))).toHaveLength(1)
      db.exec('DROP TRIGGER interrupted')
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      const recovered = yield* untilLiveRun(directory, journal, path, fixture.queuedIn)
      expect(recovered).toHaveLength(1)
      // The retried move reclaims the fresh child and appends its withdrawal.
      const retried = yield* submitThrough(journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief),
        takeAsIsInput(reviewed.read))
      expect(retried.state.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Done', accepted: { _tag: 'Owner' },
      })
      expect(retried.state.proposals.get(proposalKey)?.phase).toEqual({ _tag: 'Removed' })
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      expect(observeBootstrap(directory, recovered[0]!.key)).toBe('ended')
      expect(existsSync(join(area, recovered[0]!.key + '.json'))).toBe(false)
    } finally {
      chmodSync(area, 0o700)
      db.close()
      mux('kill-server')
    }
  })))), 60_000)

test('a record that outlived its ended pane does not abort the stop-intent loop', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    yield* create(journal)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '7'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify({
      _tag: 'Staff', session: { _tag: 'Session', key: session.key },
      verifier: digest(token(runKey)), proof: digest('proof'),
    }))
    const mux = boot(directory, runKey)
    try {
      // The pane ended but its record survived, as after a crash between stop and unlink.
      // A shutdown can briefly read unknown; either way no live child remains.
      stopBootstrap(directory, runKey)
      expect(observeBootstrap(directory, runKey)).not.toBe('live')
      const stops = stopArea(directory, journal, path)
      mkdirSync(stops, { recursive: true })
      writeFileSync(join(stops, 'stop-' + 'b'.repeat(32) + '.json'), JSON.stringify({
        session: { _tag: 'Session', key: session.key }, queuedIn: 1,
        line: { _tag: 'Task', key: taskKey },
      }))
      // The record itself cannot be removed: the stop failure must not skip the intent loop.
      chmodSync(area, 0o500)
      const first = yield* Effect.result(projectRuns(directory, journal, undefined, undefined, withStaffBrief).review)
      chmodSync(area, 0o700)
      expect(Result.isSuccess(first)).toBe(true)
      expect(readdirSync(stops)).toEqual([])
      expect(existsSync(join(area, runKey + '.json'))).toBe(true)
      // The next poll re-stops the ended pane and removes the record.
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(existsSync(join(area, runKey + '.json'))).toBe(false)
    } finally { chmodSync(area, 0o700); mux('kill-server') }
  })))), 60_000)
