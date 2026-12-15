import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap, stopBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { Direction, TaskKey, type Of, Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import {
  activateTasks, begin, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, send, taskKey,
} from '../../../../src/store/task.probe.ts'

// Brief 5 C4 / review 1 R3 rows 1, 3, 4 and 5: the acceptance's durable stop intent is
// reconciled after a restart. These replays use the real run-record area, real tmux panes,
// and the shipped `projectRuns` reconciler, not a rewritten state.

const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })

const token = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const runArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-runs')
const stopArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-stops')
const reviewRecord = (run: string, queuedIn: number, key: Of<typeof TaskKey>) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)), queuedIn,
  line: { _tag: 'Task', key },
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
const checked = <A>(label: string, effect: Effect.Effect<A, { readonly code: string }>) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(effect)
    if (Result.isFailure(result)) throw new Error(label + ': ' + result.failure.code)
    return result.success
  })
const boot = (dir: string, key: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  const started = mux('new-session', '-d', '-s', 'boot-' + key, 'sleep 90')
  if (started.exitCode !== 0) throw new Error('Could not start the fake pane ' + key)
  return mux
}
const untilEnded = (dir: string, key: string) => Effect.gen(function* () {
  for (let index = 0; index < 80 && observeBootstrap(dir, key) !== 'ended'; index++)
    yield* Effect.promise(() => Bun.sleep(25))
  expect(observeBootstrap(dir, key)).toBe('ended')
})
const writeStop = (dir: string, journal: Journal, path: string, key: string, queuedIn: number,
  task: Of<typeof TaskKey> = taskKey) => {
  const area = stopArea(dir, journal, path)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, 'stop-' + key + '.json'), JSON.stringify({
    session: { _tag: 'Session', key: session.key }, queuedIn, line: { _tag: 'Task', key: task },
  }))
}
const waitingReview = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, promptDirection)
  let state = active
  state = (yield* send(journal, state.read)).state
  state = (yield* begin(journal, state.read)).state
  state = (yield* staffInput(journal, resultInput(state.read, 7, 1))).state
  state = (yield* commandOutcomes(journal, state.read)).state
  return state
})
const assignedReview = (journal: Journal) => Effect.gen(function* () {
  const waiting = yield* waitingReview(journal)
  const assigned = yield* startChild(journal, waiting, taskKey, session, 'Review')
  const phase = assigned.state.tasks.get(taskKey)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned task review')
  return { state: assigned.state, queuedIn: phase.assignment.queuedIn }
})

const groupParent = TaskKey.make('task:group-parent')
const groupHead = TaskKey.make('task:group-first')
const groupSecond = TaskKey.make('task:group-second')
const groupThird = TaskKey.make('task:group-third')
const groupWaiting = (journal: Journal) => Effect.gen(function* () {
  const hostStaff = Schema.decodeUnknownSync(Staff)({
    ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] }, launch: 'sh -c "sleep 90"',
  })
  const makerStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' } })
  const pipelineStaff = Schema.decodeUnknownSync(Staff)({
    ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
  })
  const opened = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[hostStaff.key, hostStaff], [makerStaff.key, makerStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const selected = Schema.decodeUnknownSync(Direction)({
    ...promptDirection,
    ...stagesAndRelations(promptDirection, [{ name: 'Write', role: host.key, reviewer: maker.key }]),
  })
  const active = yield* activateTasks(journal, staffed, selected)
  let state = active
  const { key: ignored, ...draft } = draftFor(state, groupParent, host, maker)
  const parts = [groupHead, groupSecond, groupThird].map((key) => ({
    task: key, name: String(key), summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: maker.key,
    labels: [], artifact: { _tag: 'None' as const }, stage: 'Write',
    order: { _tag: 'Independent' as const },
    why: 'This part runs beside its siblings under the parent’s contract.',
  }))
  state = (yield* ownerInput(journal, {
    read: state.read, line: 'Task', key: ignored, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: {
      why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.', parts,
    } },
  })).state
  for (const key of [groupHead, groupSecond, groupThird]) {
    state = (yield* checked('begin ' + key, staffInput(journal,
      { read: state.read, line: 'Task', key, move: 'next', input: {} }, session))).state
    state = (yield* checked('result ' + key, staffInput(journal, {
      read: state.read, line: 'Task', key, move: 'next', input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: key + '.txt', image: { _tag: 'Present' as const, contents: '7' },
          changed: [{ first: 1, last: 1 }] }],
      },
    }, session))).state
    state = (yield* checked('commands ' + key, recordTaskCommands(journal, key, state.read, []))).state
  }
  const dispatched = yield* checked('dispatch ' + groupHead, startChild(journal, state, groupHead, session, 'Review'))
  const phase = dispatched.state.tasks.get(groupHead)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the grouped review assignment')
  return { state: dispatched.state, queuedIn: phase.assignment.queuedIn }
})

// R3 row 1 / stopIntentLive: a leftover intent whose assignment still has a live child starts
// no second child and is cleared; the assignment keeps its child, actor and basis.
test('stopIntentLive leaves one live child and clears duplicate intents', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* assignedReview(journal)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '7'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn, taskKey)))
    const mux = boot(directory, runKey)
    try {
      writeStop(directory, journal, path, 'a'.repeat(32), fixture.queuedIn)
      writeStop(directory, journal, path, 'b'.repeat(32), fixture.queuedIn)
      const before = yield* readOpenProject(journal)
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      // Exactly the original child remains; no second child was launched.
      expect(records(directory, journal, path).map(({ key }) => key)).toEqual([runKey])
      expect(observeBootstrap(directory, runKey)).toBe('live')
      // Both duplicate intents are cleared.
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      // The assignment keeps its actor, entry and basis.
      const after = yield* readOpenProject(journal)
      expect(after.tasks.get(taskKey)?.phase).toEqual(before.tasks.get(taskKey)?.phase)
      expect(after.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: fixture.queuedIn },
      })
      expect(yield* journal.eventsAfter(before.read)).toEqual([])
    } finally { mux('kill-server') }
  })))), 60_000)

// R3 row 3 / stopIntentStale: after the release append has landed, a stale intent is cleared
// without starting a child or releasing anything again.
test('stopIntentStale clears an intent whose review was released', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* assignedReview(journal)
    // The release append has landed: the task waits at its group entry.
    const released = (yield* observeSession(journal, fixture.state, session.key, 'Ended')).state
    const before = yield* readOpenProject(journal)
    expect(before.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: fixture.queuedIn },
    })
    writeStop(directory, journal, path, 'c'.repeat(32), fixture.queuedIn)
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    expect(records(directory, journal, path)).toEqual([])
    expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
    expect(yield* journal.eventsAfter(before.read)).toEqual([])
    expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.phase).toEqual(before.tasks.get(taskKey)?.phase)
    // `released` is only a name for the append boundary the assertion above read back.
    expect(released.tasks.get(taskKey)?.phase._tag).toBe('Reviewing')
  })))), 60_000)

test('stopIntentStale clears an intent whose review is already Done', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* assignedReview(journal)
    const done = (yield* reportReview(journal, fixture.state, 'Holds')).state
    const before = yield* readOpenProject(journal)
    expect(before.tasks.get(taskKey)?.phase._tag).toBe('Done')
    writeStop(directory, journal, path, 'd'.repeat(32), fixture.queuedIn)
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    expect(records(directory, journal, path)).toEqual([])
    expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
    expect(yield* journal.eventsAfter(before.read)).toEqual([])
    expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.phase).toEqual(before.tasks.get(taskKey)?.phase)
    expect(done.tasks.get(taskKey)?.phase._tag).toBe('Done')
  })))), 60_000)

// R3 row 4 / stopIntentEnded: a record that outlived its ended pane is removed once, the
// intent step still runs, and a second reconciliation is a harmless no-op.
test('stopIntentEnded removes an ended record once and still reaches the intent step', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* assignedReview(journal)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '6'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn, taskKey)))
    const mux = boot(directory, runKey)
    try {
      // The stop landed before the crash, but the record and the intent survived.
      stopBootstrap(directory, runKey)
      yield* untilEnded(directory, runKey)
      writeStop(directory, journal, path, 'e'.repeat(32), fixture.queuedIn)
      const before = yield* readOpenProject(journal)
      const first = yield* Effect.result(projectRuns(directory, journal, undefined, undefined, withStaffBrief).review)
      expect(Result.isSuccess(first)).toBe(true)
      expect(yield* journal.eventsAfter(before.read)).toEqual([])
      expect(existsSync(join(area, runKey + '.json'))).toBe(false)
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      // The intent step gave the same assignment one replacement child.
      const replacement = records(directory, journal, path)
      expect(replacement).toHaveLength(1)
      expect(replacement[0]!.key).not.toBe(runKey)
      expect(replacement[0]!.record).toMatchObject({
        _tag: 'Review', queuedIn: fixture.queuedIn, line: { _tag: 'Task', key: taskKey },
      })
      expect(observeBootstrap(directory, replacement[0]!.key)).toBe('live')
      // A second reconciliation removes nothing else and starts no second child.
      const second = yield* Effect.result(projectRuns(directory, journal, undefined, undefined, withStaffBrief).review)
      expect(Result.isSuccess(second)).toBe(true)
      expect(records(directory, journal, path).map(({ key }) => key)).toEqual([replacement[0]!.key])
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
    } finally { mux('kill-server') }
  })))), 60_000)

// R3 row 5 / acceptanceGroupStop, crash before the append: one child served a three-member
// cohort; the restart opens exactly one fresh child for the cohort head.
test('acceptanceGroupStop opens one replacement for the cohort head after the stop crash', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* groupWaiting(journal)
    const area = runArea(directory, journal, path)
    mkdirSync(area, { recursive: true })
    const runKey = '5'.repeat(32)
    writeFileSync(join(area, runKey + '.json'), JSON.stringify(reviewRecord(runKey, fixture.queuedIn, groupHead)))
    const mux = boot(directory, runKey)
    try {
      // The acceptance confirmed the stop, then the process died before its append.
      stopBootstrap(directory, runKey)
      yield* untilEnded(directory, runKey)
      unlinkSync(join(area, runKey + '.json'))
      writeStop(directory, journal, path, 'f'.repeat(32), fixture.queuedIn, groupHead)
      const before = yield* readOpenProject(journal)
      yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
      // One replacement, bound to the cohort head and the group's one entry.
      const replacement = records(directory, journal, path)
      expect(replacement).toHaveLength(1)
      expect(replacement[0]!.record).toMatchObject({
        _tag: 'Review', queuedIn: fixture.queuedIn, line: { _tag: 'Task', key: groupHead },
      })
      expect(observeBootstrap(directory, replacement[0]!.key)).toBe('live')
      expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
      // Every member is still Assigned under the same actor and group entry.
      const after = yield* readOpenProject(journal)
      for (const key of [groupHead, groupSecond, groupThird])
        expect(after.tasks.get(key)?.phase).toMatchObject({
          _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn: fixture.queuedIn },
        })
      expect(yield* journal.eventsAfter(before.read)).toEqual([])
    } finally { mux('kill-server') }
  })))), 60_000)

// R3 row 5 / acceptanceGroupStop, append landed: every member is released once at the group's
// oldest entry, no replacement opens, and the stale intent is cleared on the next restart.
test('acceptanceGroupStop releases every cohort member once and clears the stale intent', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const fixture = yield* groupWaiting(journal)
    const before = yield* readOpenProject(journal)
    // The serving child's session ends, the real release append lands for the whole cohort.
    const released = (yield* observeSession(journal, fixture.state, session.key, 'Ended')).state
    const events = yield* journal.eventsAfter(before.read)
    const releases = events.filter((event): event is Extract<typeof event, { line: 'Task' }> =>
      event.line === 'Task' && event.from === 'Reviewing' && event.move === 'release')
    expect(releases.map(({ key }) => key).sort()).toEqual([groupHead, groupSecond, groupThird].sort())
    expect(new Set(releases.map(({ key }) => key)).size).toBe(3)
    const groupPlace = fixture.queuedIn
    for (const key of [groupHead, groupSecond, groupThird])
      expect(released.tasks.get(key)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: groupPlace },
      })
    // No member is Done and no replacement child was opened.
    expect(records(directory, journal, path)).toEqual([])
    // The stale intent is cleared without appending a second release.
    writeStop(directory, journal, path, '0'.repeat(32), groupPlace, groupHead)
    yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
    expect(readdirSync(stopArea(directory, journal, path))).toEqual([])
    expect(records(directory, journal, path)).toEqual([])
    const after = yield* readOpenProject(journal)
    expect(yield* journal.eventsAfter(after.read)).toEqual([])
    expect(after.read).toBe(released.read)
    for (const key of [groupHead, groupSecond, groupThird])
      expect(after.tasks.get(key)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: groupPlace },
      })
  })))), 60_000)
