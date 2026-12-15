// Unit tests of `projectRuns` review reconciliation and submission preflight/recovery.
import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap, stopBootstrap } from './bootstrap.ts'
import { projectRuns } from './project-runs.ts'
import { staffSessionOperations, type Sessions } from './staff-session.ts'
import { withStaffBrief } from '../words/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import {
  acceptSettings, acceptStaffing, cliProposal, direction, evidence, minorRisk, settingsValue, stagesAndRelations,
} from '../../src/store/proposal.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import { Authority, CommitSubmission, submit } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import {
  Brief, ContractText, Direction, ProposalKey, Rationale, ReadPosition, RelayedActKey, Staff, TaskKey, boundHostSession, staffedIn, type LiveSession, type Of, type Project,
} from '../../core/schema/project.ts'
import { digest, type Journal } from '../../core/services/project.ts'
import { nextHostReview } from '../../core/state/host-review.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey, taskLine,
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

const runArea = (dir: string) => join(dir, '.work', 'test', 'project-runs')
const stopArea = (dir: string) => join(dir, '.work', 'test', 'project-stops')
const runToken = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const reviewRecord = (run: string, queuedIn: number, line: object) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(runToken(run)), queuedIn, line,
})
const bootPane = (dir: string, key: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  const started = mux('new-session', '-d', '-s', 'boot-' + key, 'sleep 90')
  if (started.exitCode !== 0) throw new Error('Could not start the fake pane ' + key)
  return mux
}
const submitAsOwnerThrough = (journal: Journal, runs: ReturnType<typeof projectRuns>, input: unknown) =>
  submit(journal, input).pipe(
    Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Human', actor: { _tag: 'Human' } } as const),
    }),
    Effect.provideService(CommitSubmission, runs.commitSubmission),
  )
const untilLiveProposalRun = (dir: string, queuedIn: number) => Effect.gen(function* () {
  for (let index = 0; index < 80; index++) {
    const live = runRecords(dir).filter(({ key, record }) =>
      record._tag === 'Review' && record.line._tag === 'Proposal' && record.line.key === fixProposal &&
      record.queuedIn === queuedIn && observeBootstrap(dir, key) !== 'ended')
    if (live.length) return live
    yield* Effect.promise(() => Bun.sleep(50))
  }
  throw new Error('Timed out waiting for the recovered proposal child')
})

test('a leftover stop intent beside a live proposal review child clears without launching a second child', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const state = yield* pendingFixReview(journal)
    const assigned = state.proposals.get(fixProposal)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const queuedIn = assigned.assignment.queuedIn
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, queuedIn,
      { _tag: 'Proposal', key: fixProposal })))
    const mux = bootPane(directory, runKey)
    try {
      const stops = stopArea(directory)
      mkdirSync(stops, { recursive: true })
      writeFileSync(join(stops, 'stop-' + 'a'.repeat(32) + '.json'), JSON.stringify({
        session: { _tag: 'Session', key: session.key }, queuedIn, line: { _tag: 'Task', key: taskKey },
      }))
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(readdirSync(stops)).toEqual([])
      expect(runRecords(directory).filter(({ key, record }) =>
        record._tag === 'Review' && record.line._tag === 'Proposal' && record.line.key === fixProposal &&
        record.queuedIn === queuedIn && observeBootstrap(directory, key) !== 'ended')).toHaveLength(1)
    } finally { mux('kill-server') }
  })))), 60_000)

test('a stale drop submission through projectRuns.commitSubmission is refused before stopping the fix review child or writing a stop intent', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const state = yield* pendingFixReview(journal)
    const assigned = state.proposals.get(fixProposal)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, assigned.assignment.queuedIn,
      { _tag: 'Proposal', key: fixProposal })))
    const mux = bootPane(directory, runKey)
    try {
      const refused = yield* Effect.result(submitAsOwnerThrough(
        journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief),
        {
          read: ReadPosition.make(Number(state.read) - 1), line: 'Task', key: taskKey, move: 'drop',
          input: { why: fixWhy, found: { _tag: 'Partly' as const, evidence: [artifactQuote] } },
        },
      ))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
      expect(yield* journal.eventsAfter(state.read)).toEqual([])
      expect(existsSync(stopArea(directory))).toBe(false)
      expect(observeBootstrap(directory, runKey)).toBe('live')
      expect(existsSync(join(area, runKey + '.json'))).toBe(true)
      expect((yield* readOpenProject(journal)).proposals.get(fixProposal)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned' },
      })
    } finally { mux('kill-server') }
  })))), 60_000)

test('a takeAsIs stop intent survives a failed append so reconciliation restores one proposal child and retry completes Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const state = yield* pendingFixReview(journal)
    const assigned = state.proposals.get(fixProposal)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const queuedIn = assigned.assignment.queuedIn
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    const runKey = '9'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, queuedIn,
      { _tag: 'Proposal', key: fixProposal })))
    const mux = bootPane(directory, runKey)
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      const takeAsIs = { read: state.read, line: 'Task', key: taskKey, move: 'takeAsIs', input: { why: fixWhy } }
      const failed = yield* Effect.result(submitAsOwnerThrough(
        journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief), takeAsIs,
      ))
      expect(failed._tag).toBe('Failure')
      expect(observeBootstrap(directory, runKey)).toBe('ended')
      expect(existsSync(join(area, runKey + '.json'))).toBe(false)
      expect(yield* journal.eventsAfter(state.read)).toEqual([])
      expect(readdirSync(stopArea(directory))).toHaveLength(1)
      db.exec('DROP TRIGGER interrupted')
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      expect(readdirSync(stopArea(directory))).toEqual([])
      const recovered = yield* untilLiveProposalRun(directory, queuedIn)
      expect(recovered).toHaveLength(1)
      const retried = yield* submitAsOwnerThrough(
        journal, projectRuns(directory, journal, undefined, undefined, withStaffBrief), takeAsIs,
      )
      expect(retried.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner' } })
      expect(retried.state.proposals.get(fixProposal)?.phase).toEqual({ _tag: 'Removed' })
      expect(readdirSync(stopArea(directory))).toEqual([])
      expect(observeBootstrap(directory, recovered[0]!.key)).toBe('ended')
      expect(existsSync(join(area, recovered[0]!.key + '.json'))).toBe(false)
    } finally {
      chmodSync(area, 0o700)
      db.close()
      mux('kill-server')
    }
  })))), 60_000)

test('an unlink failure on an ended run record does not abort projectRuns.review before clearing stop intents and removes the record once writable', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const opened = yield* create(journal)
    // Start a live host session so hostRunner resolves without depending on TMUX_PANE in process.env.
    yield* startSession(journal, opened.state, {
      key: session.key, staff: staff.key, address: session.address, staffedIn: staffedIn(opened.state),
    })
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    const runKey = '7'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify({
      _tag: 'Staff', session: { _tag: 'Session', key: session.key },
      verifier: digest(runToken(runKey)), proof: digest('proof'),
    }))
    const mux = bootPane(directory, runKey)
    try {
      stopBootstrap(directory, runKey)
      expect(observeBootstrap(directory, runKey)).not.toBe('live')
      const stops = stopArea(directory)
      mkdirSync(stops, { recursive: true })
      writeFileSync(join(stops, 'stop-' + 'b'.repeat(32) + '.json'), JSON.stringify({
        session: { _tag: 'Session', key: session.key }, queuedIn: 1, line: { _tag: 'Task', key: taskKey },
      }))
      chmodSync(area, 0o500)
      const first = yield* Effect.result(projectRuns(directory, journal, {}, undefined, withStaffBrief).review)
      chmodSync(area, 0o700)
      expect(Result.isSuccess(first)).toBe(true)
      expect(readdirSync(stops)).toEqual([])
      expect(existsSync(join(area, runKey + '.json'))).toBe(true)
      yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
      expect(existsSync(join(area, runKey + '.json'))).toBe(false)
    } finally { chmodSync(area, 0o700); mux('kill-server') }
  })))), 60_000)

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
    if (previous === undefined) delete process.env.PATH
    else process.env.PATH = previous
    rmSync(root, { recursive: true, force: true })
  }
}

const unreadableFixReview = (directory: string, journal: Journal) => Effect.gen(function* () {
  const state = yield* pendingFixReview(journal)
  const assigned = state.proposals.get(fixProposal)?.phase
  if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned fix review')
  const queuedIn = assigned.assignment.queuedIn
  const area = runArea(directory)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, unreadableRun + '.json'), JSON.stringify(reviewRecord(
    unreadableRun, queuedIn, { _tag: 'Proposal', key: fixProposal },
  )))
  return { state, queuedIn, area }
})

const dropFixInput = (read: Of<typeof ReadPosition>) => ({
  read, line: 'Task', key: taskKey, move: 'drop',
  input: { why: fixWhy, found: { _tag: 'Partly' as const, evidence: [artifactQuote] } },
})

test('a drop submission with an unreadable proposal review child fails without clearing its run record or stop intent', () =>
  withJournal((path) => withFakeTmux((mode) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const { state, area } = yield* unreadableFixReview(directory, journal)
    mode('unknown')
    const failed = yield* Effect.result(submitAsOwnerThrough(
      journal, projectRuns(directory, journal, {}, undefined, withStaffBrief), dropFixInput(state.read),
    ))
    expect(failed._tag).toBe('Failure')
    expect(existsSync(join(area, unreadableRun + '.json'))).toBe(true)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    expect(readdirSync(stopArea(directory))).toHaveLength(1)
  }))))), 60_000)

test('projectRuns.review retains a stop intent without launching a duplicate while the proposal review child is unreadable', () =>
  withJournal((path) => withFakeTmux((mode) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const { state } = yield* unreadableFixReview(directory, journal)
    mode('unknown')
    const failed = yield* Effect.result(submitAsOwnerThrough(
      journal, projectRuns(directory, journal, {}, undefined, withStaffBrief), dropFixInput(state.read),
    ))
    if (failed._tag !== 'Failure') throw new Error('Expected unreadable stop to fail')
    yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
    expect(readdirSync(stopArea(directory))).toHaveLength(1)
    expect(runRecords(directory)).toHaveLength(1)
    expect(runRecords(directory)[0]!.key).toBe(unreadableRun)
  }))))), 60_000)

test('projectRuns.review replaces an unreadable proposal review child once the probe reports ended', () =>
  withJournal((path) => withFakeTmux((mode) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const { state, queuedIn } = yield* unreadableFixReview(directory, journal)
    mode('unknown')
    const failed = yield* Effect.result(submitAsOwnerThrough(
      journal, projectRuns(directory, journal, {}, undefined, withStaffBrief), dropFixInput(state.read),
    ))
    if (failed._tag !== 'Failure') throw new Error('Expected unreadable stop to fail')
    mode('ended')
    yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
    expect(readdirSync(stopArea(directory))).toEqual([])
    const recovered = runRecords(directory)
    expect(recovered).toHaveLength(1)
    expect(recovered[0]!.key).not.toBe(unreadableRun)
    expect((yield* readOpenProject(journal)).proposals.get(fixProposal)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn },
    })
  }))))), 60_000)

const firstPart = TaskKey.make('task:first')
const reviewContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) => {
  const phase = project.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the contract review')
  return cliProposal(journal, project, {
    read: project.read, line: 'Proposal', key: proposal, move: 'review',
    input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })
}
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{
        path: 'first.txt',
        image: { _tag: 'Present' as const, contents: '7\n8' },
        changed: [{ first: 1, last: 1 }],
      }],
    },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, session, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
  }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key })),
  }))).state
})

test('accepting a superseding contract through projectRuns.commitSubmission stops the assigned recheck child, deletes its run record, keeps the staff session live, and appends release and recheck', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    state = yield* openParent(journal, state)
    const v1 = ProposalKey.make('proposal:v1')
    const v2 = ProposalKey.make('proposal:v2')
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContract(journal, state, v1)
    state = (yield* reviewContract(journal, state, v1)).state
    state = yield* finishPart(journal, state, firstPart)
    state = yield* pendingContract(journal, state, v2)
    state = (yield* reviewContract(journal, state, v2)).state
    state = (yield* recordTaskCommands(journal, firstPart, state.read, [])).state
    state = (yield* startChild(journal, state, firstPart, session, 'Review')).state
    const assigned = state.tasks.get(firstPart)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck child')

    state = yield* pendingContract(journal, state, v3)
    const pending = state.proposals.get(v3)
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the superseding contract review')
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    const childRun = '7'.repeat(32)
    writeFileSync(join(area, childRun + '.json'), JSON.stringify(reviewRecord(
      childRun, assigned.assignment.queuedIn, { _tag: 'Task', key: firstPart },
    )))
    const staffPane = session.key.slice('session:'.length)
    const mux = bootPane(directory, childRun)
    try {
      const startedStaff = mux('new-session', '-d', '-s', 'boot-' + staffPane, 'sleep 90')
      if (startedStaff.exitCode !== 0) throw new Error('Could not start the fake staff pane')
      const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
      const before = state.read
      const accepted = yield* submit(journal, {
        read: before, line: 'Proposal', key: pending.key, move: 'review',
        input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
      }).pipe(
        Effect.provideService(Authority, {
          actor: Effect.succeed({
            _tag: 'Review' as const, session, line: 'Proposal' as const,
            key: pending.key, queuedIn: pending.phase.assignment.queuedIn,
          }),
        }),
        Effect.provideService(CommitSubmission, runs.commitSubmission),
      )
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      expect(existsSync(join(area, childRun + '.json'))).toBe(false)
      expect(observeBootstrap(directory, staffPane)).toBe('live')
      expect(accepted.state.sessions.get(session.key)?._tag).toBe('Live')
      expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
        ['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck'],
      ])
      const phase = accepted.state.tasks.get(firstPart)?.phase
      if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck')
        throw new Error('Expected the released recheck')
      expect(phase.basis.changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : '')).toEqual(
        [...promises(String(v3))],
      )
    } finally { mux('kill-server') }
  })))), 60_000)

test('during a host-relayed Drop submission through projectRuns.commitSubmission, the durable stop intent is written and the pending fix proposal review child is stopped before the journal append runs, then both intent and run record are cleaned up after commit', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const state = yield* pendingFixReview(journal)
    const assigned = state.proposals.get(fixProposal)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const hostSession = boundHostSession(state)
    if (!hostSession) throw new Error('Expected the bound host')
    const child = '9'.repeat(32)
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, child + '.json'), JSON.stringify(reviewRecord(
      child, assigned.assignment.queuedIn, { _tag: 'Proposal', key: fixProposal },
    )))
    const staffPane = session.key.slice('session:'.length)
    const mux = bootPane(directory, child)
    const shim = join(directory, 'shim')
    const seen = join(directory, 'before-stop')
    const saved = process.env.PATH
    try {
      const startedStaff = mux('new-session', '-d', '-s', 'boot-' + staffPane, 'sleep 90')
      if (startedStaff.exitCode !== 0) throw new Error('Could not start the fake staff pane')
      mkdirSync(shim)
      const real = Bun.which('tmux')
      if (!real) throw new Error('Missing tmux')
      writeFileSync(join(shim, 'tmux'), [
        '#!/bin/sh',
        'if [ "$5" = kill-session ] && [ "$7" = "=boot-' + child + '" ]; then',
        '  python3 - "$REVIEW_DB" "$REVIEW_STOP" > "$REVIEW_SEEN" <<\'PYSQL\'',
        'import os, sqlite3, sys',
        'intent = os.path.isdir(sys.argv[2]) and len(os.listdir(sys.argv[2])) > 0',
        'print("read", sqlite3.connect(sys.argv[1]).execute("select max(number) from project_event").fetchone()[0],',
        '      "intent", "yes" if intent else "no")',
        'PYSQL',
        'fi',
        'exec "$REVIEW_TMUX" "$@"',
        '',
      ].join('\n'), { mode: 0o700 })
      process.env.PATH = shim + ':' + (saved ?? '')
      process.env.REVIEW_DB = join(path, 'journal.db')
      process.env.REVIEW_TMUX = real
      process.env.REVIEW_SEEN = seen
      process.env.REVIEW_STOP = stopArea(directory)
      const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
      yield* submit(journal, {
        read: Number(state.read), line: 'Act', key: RelayedActKey.make('act:owner-drop'), move: 'relay',
        input: { words: 'Drop it.', move: { _tag: 'Drop', task: taskKey, why: fixWhy, found: { _tag: 'Partly', evidence: [artifactQuote] } } },
      }).pipe(
        Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: hostSession }) }),
        Effect.provideService(CommitSubmission, runs.commitSubmission),
      )
      expect(existsSync(seen)).toBe(true)
      expect(readFileSync(seen, 'utf8').trim()).toBe('read ' + String(state.read) + ' intent yes')
      expect(existsSync(stopArea(directory)) ? readdirSync(stopArea(directory)) : []).toEqual([])
      expect(observeBootstrap(directory, child)).toBe('ended')
      expect(existsSync(join(area, child + '.json'))).toBe(false)
    } finally {
      if (saved === undefined) delete process.env.PATH
      else process.env.PATH = saved
      delete process.env.REVIEW_DB; delete process.env.REVIEW_TMUX; delete process.env.REVIEW_SEEN; delete process.env.REVIEW_STOP
      chmodSync(area, 0o700)
      mux('kill-server')
    }
  })))), 60_000)

test('a superseding contract acceptance whose append fails restores a fresh live review child in process', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    state = yield* openParent(journal, state)
    const v1 = ProposalKey.make('proposal:v1')
    const v2 = ProposalKey.make('proposal:v2')
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContract(journal, state, v1)
    state = (yield* reviewContract(journal, state, v1)).state
    state = yield* finishPart(journal, state, firstPart)
    state = yield* pendingContract(journal, state, v2)
    state = (yield* reviewContract(journal, state, v2)).state
    state = (yield* recordTaskCommands(journal, firstPart, state.read, [])).state
    state = (yield* startChild(journal, state, firstPart, session, 'Review')).state
    const assigned = state.tasks.get(firstPart)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck child')

    state = yield* pendingContract(journal, state, v3)
    const pending = state.proposals.get(v3)
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the superseding contract review')
    const area = runArea(directory)
    mkdirSync(area, { recursive: true })
    const childRun = '7'.repeat(32)
    writeFileSync(join(area, childRun + '.json'), JSON.stringify(reviewRecord(
      childRun, assigned.assignment.queuedIn, { _tag: 'Task', key: firstPart },
    )))
    const staffPane = session.key.slice('session:'.length)
    const mux = bootPane(directory, childRun)
    const db = new Database(join(path, 'journal.db'))
    try {
      const startedStaff = mux('new-session', '-d', '-s', 'boot-' + staffPane, 'sleep 90')
      if (startedStaff.exitCode !== 0) throw new Error('Could not start the fake staff pane')
      const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
      const before = state.read
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      const failed = yield* Effect.result(submit(journal, {
        read: before, line: 'Proposal', key: pending.key, move: 'review',
        input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
      }).pipe(
        Effect.provideService(Authority, {
          actor: Effect.succeed({
            _tag: 'Review' as const, session, line: 'Proposal' as const,
            key: pending.key, queuedIn: pending.phase.assignment.queuedIn,
          }),
        }),
        Effect.provideService(CommitSubmission, runs.commitSubmission),
      ))
      expect(failed._tag).toBe('Failure')
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      expect(yield* journal.eventsAfter(before)).toEqual([])
      const taskRuns = runRecords(directory).filter(({ record }) =>
        record._tag === 'Review' && record.line._tag === 'Task')
      expect(taskRuns.map(({ record }) => [record.line.key, record.queuedIn])).toEqual([
        [firstPart, assigned.assignment.queuedIn],
      ])
      expect(taskRuns[0]!.key).not.toBe(childRun)
      expect(observeBootstrap(directory, taskRuns[0]!.key)).toBe('live')
      expect(existsSync(stopArea(directory)) ? readdirSync(stopArea(directory)) : []).toEqual([])
      expect((yield* readOpenProject(journal)).tasks.get(firstPart)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: assigned.assignment.queuedIn },
      })
    } finally {
      db.exec('DROP TRIGGER IF EXISTS interrupted')
      db.close()
      mux('kill-server')
    }
  })))), 60_000)

test('hosted dispatch refuses a FIFO jump before launching a provider child', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const hostStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
    })
    const queueStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
    })
    const pipelineStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
    })
    const staged = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
    })
    const journal = yield* open(path)
    const created = yield* create(journal, [maker], hostStaff)
    const staffed = yield* acceptStaffing(journal, created.state, {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    const base = yield* activateTasks(journal, staffed, staged)
    const live = base.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing bound host session')
    const queueTask = (project: Project, key: Of<typeof TaskKey>, actor: LiveSession) => Effect.gen(function* () {
      let next = (yield* staffInput(journal, { read: project.read, line: 'Task', key, move: 'next', input: {} }, actor)).state
      next = (yield* staffInput(journal, {
        read: next.read, line: 'Task', key, move: 'next', input: {
          attempt: 1, answer: 'Result',
          files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
        },
      }, actor)).state
      return (yield* recordTaskCommands(journal, key, next.read, [])).state
    })
    const sa = TaskKey.make('task:group-parent')
    const ra1 = TaskKey.make('task:group-ra1')
    const ra2 = TaskKey.make('task:group-ra2')
    const rb = TaskKey.make('task:group-rb')
    const { key: ignored, ...draft } = draftFor(base, sa, host, maker)
    let state = (yield* ownerInput(journal, {
      read: base.read, line: 'Task', key: sa, move: 'open',
      input: {
        ...draft, _tag: 'Partition',
        partition: {
          why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
          parts: [ra1, ra2].map((task) => ({
            task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
            brief: 'Complete the part.', reviewer: draft.reviewer, labels: [],
            artifact: { _tag: 'None' as const }, stage: 'Stage 1',
            order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
          })),
        },
      },
    })).state
    state = (yield* send(journal, state.read, rb, host, maker)).state
    state = yield* queueTask(state, rb, live)
    state = yield* queueTask(state, ra1, live)
    expect(nextHostReview(state)?.key).toBe(rb)
    let launches = 0
    const provider: Sessions = {
      reconcile: () => Effect.void, launch: () => Effect.succeed(null), stop: () => Effect.void,
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.sync(() => { launches++ }),
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    const refused = yield* Effect.result(operations.child(live.key, ra1, 'Review', staffedIn(state)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused))
      expect(String(refused.failure.why)).toBe('Wait for review in the host queue. The host opens the review.')
    expect(launches).toBe(0)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))
