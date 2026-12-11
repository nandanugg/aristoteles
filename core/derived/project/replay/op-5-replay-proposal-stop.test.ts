import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns } from '../../../../adapters/live/project-runs.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptSettings, acceptStaffing, cliProposal, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { Authority, CommitSubmission, submit } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  Direction, GuidanceText, ProposalKey, Rationale,
  AiStaff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, promptDirection, reportReview, resultInput, send, taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'

// Brief 5 C4 / review 1 R3 row 6 / stopIntentProposal: the drop and take-as-is stop path
// writes the same durable intent an acceptance writes before it stops the pending fix
// review's child. A crash between the stop and the append leaves the intent; a restart
// gives the proposal review exactly one fresh child, and the retry completes the move.

const proposalKey = ProposalKey.make('proposal:fix')
const proposalLine = { line: 'Proposal', key: proposalKey } as const
const why = Rationale.make('The pending fix does not change the result.')
const shellStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, launch: 'sh -c "sleep 90"' })
const fixValue = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, text: GuidanceText.make('Use a clear result. Revision 1') })),
  })),
})
const shellProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  return (yield* startWork(journal, active)).state
})
const working = (journal: Journal) => Effect.gen(function* () {
  const project = yield* shellProject(journal)
  const sent = yield* send(journal, project.read)
  const configured = yield* acceptSettings(journal, sent.state, settingsValue(0))
  return (yield* begin(journal, configured.read)).state
})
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
    ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value: fixValue },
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
const runArea = (dir: string, journal: Journal, path: string) =>
  join(dir, '.work', 'project-runs', digest(journal.directory.href + '\0' + path))
const stopArea = (dir: string, journal: Journal, path: string) =>
  join(dir, '.work', 'project-stops', digest(journal.directory.href + '\0' + path))
const reviewRecord = (run: string, queuedIn: number) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)), queuedIn,
  line: { _tag: 'Proposal', key: proposalKey },
})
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
const boot = (dir: string, key: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  const started = mux('new-session', '-d', '-s', 'boot-' + key, 'sleep 90')
  if (started.exitCode !== 0) throw new Error('Could not start the fake pane ' + key)
  return mux
}
const untilLive = (dir: string, journal: Journal, path: string, queuedIn: number) => Effect.gen(function* () {
  for (let index = 0; index < 80; index++) {
    const live = records(dir, journal, path).filter(({ key, record }) =>
      record._tag === 'Review' && record.line._tag === 'Proposal' &&
      record.line.key === proposalKey && record.queuedIn === queuedIn && observeBootstrap(dir, key) === 'live')
    if (live.length) return live
    yield* Effect.promise(() => Bun.sleep(25))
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
// A child the probe cannot classify is still a possibly serving child. The fake keeps the
// stopped record's probe unreadable until the test asks it to read the dead child.
const unreadableRun = '9'.repeat(32)
const withFakeTmux = async <A>(run: (mode: (text: string) => void) => Promise<A>): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), 'stop-unreadable-'))
  const bin = join(root, 'bin')
  const mode = join(root, 'mode')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), `#!/bin/sh
key=
for arg in "$@"; do
  case "$arg" in
    =boot-*) key=\${arg#=boot-};;
    boot-*) key=\${arg#boot-};;
  esac
done
case " $* " in
  *" new-session "*) printf '%s\\n' '%3'; exit 0;;
esac
case " $* " in
  *" list-panes "*)
    if [ "$key" = '${unreadableRun}' ]; then
      case "$(cat '${mode}')" in
        unknown) echo 'error connecting to the server (Permission denied)' >&2; exit 1;;
        ended) echo 'no server running on the socket' >&2; exit 1;;
      esac
    fi
    printf '0\\n'; exit 0;;
esac
exit 0
`, { mode: 0o700 })
  const previous = process.env.PATH
  process.env.PATH = bin + ':' + (previous ?? '')
  try {
    return await run((text) => writeFileSync(mode, text))
  } finally {
    process.env.PATH = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test('stopIntentProposal keeps the intent and restores the proposal review after a failed stop', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    const fixture = yield* pendingFixReview(journal)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn)))
    const mux = boot(directory, runKey)
    try {
      // The record cannot be unlinked: the stop ends the pane, then fails, leaving the
      // intent on disk and the append unrun.
      chmodSync(area, 0o500)
      const failed = yield* Effect.result(submitThrough(journal, projectRuns(directory, path, journal),
        dropInput(fixture.state.read)))
      chmodSync(area, 0o700)
      expect(failed._tag).toBe('Failure')
      expect(observeBootstrap(directory, runKey)).not.toBe('live')
      expect(existsSync(join(area, runKey + '.json'))).toBe(true)
      expect(yield* journal.eventsAfter(fixture.state.read)).toEqual([])
      expect(readdirSync(stopArea(directory, journal, path))).toHaveLength(1)
      // The proposal still owns the assignment, so the owner can reclaim it.
      expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned' },
      })
      // A fresh adapter reconciles the intent and gives the same assignment exactly one child.
      yield* projectRuns(directory, path, journal).review
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      const recovered = yield* untilLive(directory, journal, path, fixture.queuedIn)
      expect(recovered).toHaveLength(1)
      expect(recovered[0]!.key).not.toBe(runKey)
      expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: fixture.queuedIn },
      })
      // The owner's retry runs the move with the recovered child and lands in one append.
      const retried = yield* submitThrough(journal, projectRuns(directory, path, journal),
        dropInput(fixture.state.read))
      expect(retried.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Dropped' })
      expect(retried.state.proposals.get(proposalKey)?.phase).toEqual({ _tag: 'Removed' })
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      expect(existsSync(join(area, recovered[0]!.key + '.json'))).toBe(false)
      expect(observeBootstrap(directory, recovered[0]!.key)).not.toBe('live')
    } finally { chmodSync(area, 0o700); mux('kill-server') }
  })))), 60_000)

test('an unreadable child keeps the stop intent and recovers when the probe reads it', () => withJournal((path) =>
  withFakeTmux((mode) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    const fixture = yield* pendingFixReview(journal)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, unreadableRun + '.json'),
      JSON.stringify(reviewRecord(unreadableRun, fixture.queuedIn)))
    // The stop ends the pane, but the probe cannot read the result: the intent must stay,
    // and a poll must neither launch a duplicate nor drop the only recovery record.
    mode('unknown')
    const failed = yield* Effect.result(submitThrough(journal, projectRuns(directory, path, journal),
      dropInput(fixture.state.read)))
    expect(failed._tag).toBe('Failure')
    expect(existsSync(join(area, unreadableRun + '.json'))).toBe(true)
    expect(yield* journal.eventsAfter(fixture.state.read)).toEqual([])
    expect(readdirSync(stopArea(directory, journal, path))).toHaveLength(1)
    yield* projectRuns(directory, path, journal).review
    expect(readdirSync(stopArea(directory, journal, path))).toHaveLength(1)
    expect(records(directory, journal, path)).toHaveLength(1)
    // Once the probe reads the dead child, the next poll stops it and launches one replacement.
    mode('ended')
    yield* projectRuns(directory, path, journal).review
    expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
    const recovered = records(directory, journal, path)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.key).not.toBe(unreadableRun)
    expect((yield* readOpenProject(journal)).proposals.get(proposalKey)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: fixture.queuedIn },
    })
  }))))), 60_000)
