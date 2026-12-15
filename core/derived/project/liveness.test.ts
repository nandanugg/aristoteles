import { expect, test } from 'bun:test'
import { DateTime, Effect } from 'effect'
import { observeSession, readOpenProject, reserveSession } from '../../actions/staff-session.ts'
import { journalGuidance } from '../../services/project.ts'
import {
  Address, HostWait, Name, ReadPosition, RetryLimit, StaffSessionKey, staffedIn,
  type Of, type Project, type ProposalValue, type StoredEvent, type Timestamp,
} from '../../schema/project.ts'
import { open, session, staff, startSession, withJournal } from '../../../src/store/project.probe.ts'
import { sharedStaffing } from '../../../src/store/staff-session.probe.ts'
import {
  HEARTBEAT_MS, ProcessId, hostWarnings, notAnswering, projectStaffLiveness, staffLiveness,
  type LivenessRecord, type LivenessWait, type StaffLiveness, type StaffLivenessRow,
} from './liveness.ts'

const stamp = (milliseconds: number): Of<typeof Timestamp> => DateTime.makeUnsafe(milliseconds)
const ms = (value: Of<typeof Timestamp>): number => value.epochMilliseconds
const pid = ProcessId.make(4242)

type Fixture = Readonly<{
  project: Project
  events: readonly StoredEvent[]
  start: number
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
}>

const withFixture = <A>(run: (area: string, value: Fixture) => Effect.Effect<A>) =>
  withJournal((area) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(area)
    const project = yield* sharedStaffing(journal)
    yield* startSession(journal, project, {
      key: session.key, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
    })
    const view = yield* readOpenProject(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const started = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
      event.from === 'Starting' && event.move === 'next')
    if (started === undefined) throw new Error('Missing live session start')
    const value: Fixture = {
      project: view, events, start: started.at.epochMilliseconds,
      guidance: journalGuidance(journal).snapshot(),
    }
    return yield* run(area, value)
  }))))

const record = (
  at: number, options: Readonly<{ wait?: LivenessWait; observed?: LivenessRecord['observed'] }> = {},
): LivenessRecord => ({
  staff: staff.key, session: session.key, at: stamp(at),
  wait: options.wait ?? { _tag: 'None' },
  observed: options.observed ?? { _tag: 'None' },
})

const liveness = (
  value: Fixture, state: {
    readonly records?: ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord>
    readonly now: number
    readonly guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>
    readonly pidAlive?: (candidate: Of<typeof ProcessId>) => boolean
  },
): StaffLiveness | undefined => staffLiveness(
  value.project, staff.key, value.events, state.records ?? new Map(),
  stamp(state.now), state.guidance ?? value.guidance, state.pidAlive,
)

const activeAt = (state: StaffLiveness | undefined): number | undefined =>
  state?._tag === 'Active' ? ms(state.at) : undefined
const sinceMs = (state: StaffLiveness | undefined): number | undefined =>
  state?._tag === 'Quiet' || state?._tag === 'Gone' ? ms(state.since) : undefined

test('a live session is Active at its last activity before the heartbeat', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const state = liveness(value, { now: value.start + HEARTBEAT_MS - 1 })
    expect(state?._tag).toBe('Active')
    expect(activeAt(state)).toBe(value.start)
  })))

test('a wait pid alive on a same-machine pane is Waiting with its pid', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const records = new Map([[session.key, record(value.start,
      { wait: { _tag: 'Waiting', pid, at: stamp(value.start) } })]])
    const state = liveness(value, {
      records, now: value.start + 20 * 60_000, pidAlive: (candidate) => candidate === pid,
    })
    expect(state).toEqual({ _tag: 'Waiting', pid })
  })))

test('a dead wait pid falls through to the activity thresholds', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const records = new Map([[session.key, record(value.start,
      { wait: { _tag: 'Waiting', pid, at: stamp(value.start) } })]])
    const state = liveness(value, {
      records, now: value.start + HEARTBEAT_MS, pidAlive: () => false,
    })
    expect(state?._tag).toBe('Quiet')
    expect(sinceMs(state)).toBe(value.start)
  })))

test('a remote thread ignores its wait pid and is judged by the thread observation', () =>
  withJournal((area) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(area)
    const project = yield* sharedStaffing(journal)
    const key = StaffSessionKey.make('session:' + '2'.repeat(32))
    const address = {
      _tag: 'Thread' as const, thread: Address.Thread.make('thread-1'),
      environment: Address.Environment.make('environment-1'),
    }
    yield* startSession(journal, project, {
      key, staff: staff.key, address, staffedIn: staffedIn(project),
    })
    const view = yield* readOpenProject(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const started = events.findLast((event) => event.line === 'Session' && event.key === key &&
      event.from === 'Starting' && event.move === 'next')!
    const start = started.at.epochMilliseconds
    const at = start + 10 * 60_000
    const records = new Map([[key, {
      staff: staff.key, session: key, at: stamp(start),
      wait: { _tag: 'Waiting' as const, pid, at: stamp(start) },
      observed: { _tag: 'Present' as const, at: stamp(at), result: { _tag: 'Ended' as const } },
    } satisfies LivenessRecord]])
    const state = staffLiveness(view, staff.key, events, records, stamp(at),
      journalGuidance(journal).snapshot(), () => true)
    expect(state?._tag).toBe('Gone')
    expect(sinceMs(state)).toBe(start)
  })))))

test('silence reaches Quiet at the fixed three-minute heartbeat', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const state = liveness(value, { now: value.start + HEARTBEAT_MS })
    expect(state?._tag).toBe('Quiet')
    expect(sinceMs(state)).toBe(value.start)
  })))

test('silence reaches Gone at the host wait when an Ended observation is taken after the last activity', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const at = value.start + 10 * 60_000
    const records = new Map([[session.key, record(value.start,
      { observed: { _tag: 'Present', at: stamp(at), result: { _tag: 'Ended' } } })]])
    const state = liveness(value, { records, now: at })
    expect(state?._tag).toBe('Gone')
    expect(sinceMs(state)).toBe(value.start)
  })))

test('an Unavailable observation is not proof of Gone', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const at = value.start + 10 * 60_000
    const records = new Map([[session.key, record(value.start,
      { observed: { _tag: 'Present', at: stamp(at), result: { _tag: 'Unavailable' } } })]])
    const state = liveness(value, { records, now: at })
    expect(state?._tag).toBe('Quiet')
    expect(sinceMs(state)).toBe(value.start)
  })))

test('an Ended observation before the last activity is stale and does not make Gone', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const observedAt = value.start + 10 * 60_000
    const last = observedAt + 60_000
    const now = last + 1_000
    const records = new Map([[session.key, record(last,
      { observed: { _tag: 'Present', at: stamp(observedAt), result: { _tag: 'Ended' } } })]])
    const state = liveness(value, { records, now })
    expect(state?._tag).toBe('Active')
    expect(activeAt(state)).toBe(last)
  })))

test('a later activity recovers a Gone staff to Active', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const goneAt = value.start + 10 * 60_000
    const previous = record(value.start,
      { observed: { _tag: 'Present', at: stamp(goneAt), result: { _tag: 'Ended' } } })
    const recovered = value.start + 10 * 60_000
    const records = new Map([[session.key, record(recovered,
      { observed: previous.observed })]])
    const state = liveness(value, { records, now: recovered + 1_000 })
    expect(state?._tag).toBe('Active')
    expect(activeAt(state)).toBe(recovered)
  })))

test('a custom host wait decides the Gone threshold', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const guidance = new Map(value.guidance)
    guidance.set(Name.make('Settings/settings@1'), {
      _tag: 'Settings', retryLimit: RetryLimit.make(1), hostWait: HostWait.make(2),
    } satisfies ProposalValue)
    const at = value.start + 2 * 60_000
    const records = new Map([[session.key, record(value.start,
      { observed: { _tag: 'Present', at: stamp(at), result: { _tag: 'Ended' } } })]])
    const state = liveness(value, { records, now: at, guidance })
    expect(state?._tag).toBe('Gone')
  })))

test('a paused latest session still has liveness', () =>
  withJournal((area) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(area)
    const project = yield* sharedStaffing(journal)
    yield* startSession(journal, project, {
      key: session.key, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
    })
    const live = yield* readOpenProject(journal)
    yield* observeSession(journal, live, session.key, 'Paused')
    const view = yield* readOpenProject(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const started = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
      event.from === 'Starting' && event.move === 'next')!
    const state = staffLiveness(view, staff.key, events, new Map(),
      stamp(started.at.epochMilliseconds + 1_000), journalGuidance(journal).snapshot())
    expect(state?._tag).toBe('Active')
  })))))

test('a missing, Starting or Ended latest session is left out of liveness', () =>
  withJournal((area) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(area)
    const project = yield* sharedStaffing(journal)
    yield* startSession(journal, project, {
      key: session.key, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
    })
    const live = yield* readOpenProject(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const now = stamp(events.at(-1)!.at.epochMilliseconds + 1_000)
    // The other staff has no session; only the live staff has a row.
    expect(projectStaffLiveness(live, events, new Map(), now, journalGuidance(journal).snapshot()))
      .toHaveLength(1)
    yield* observeSession(journal, live, session.key, 'Ended')
    const ended = yield* readOpenProject(journal)
    const endedEvents = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(staffLiveness(ended, staff.key, endedEvents, new Map(), now, journalGuidance(journal).snapshot()))
      .toBeUndefined()
    const ending = endedEvents.at(-1)!
    const nextKey = StaffSessionKey.make('session:' + '3'.repeat(32))
    yield* reserveSession(journal, ended, nextKey, staff, staffedIn(ended))
    const starting = yield* readOpenProject(journal)
    const startingEvents = yield* journal.eventsAfter(ReadPosition.make(0))
    const later = stamp(ending.at.epochMilliseconds + 1_000)
    expect(projectStaffLiveness(starting, startingEvents, new Map(), later,
      journalGuidance(journal).snapshot())).toEqual([])
  })))))

test('host warnings are the Quiet and Gone rows and not Active or Waiting', () =>
  withFixture((_area, value) => Effect.sync(() => {
    const quiet = liveness(value, { now: value.start + HEARTBEAT_MS })
    expect(quiet?._tag).toBe('Quiet')
    const rows: readonly StaffLivenessRow[] = [
      { staff: staff.key, session: session.key, state: { _tag: 'Active', at: stamp(value.start) } },
      { staff: staff.key, session: session.key, state: { _tag: 'Waiting', pid } },
      { staff: staff.key, session: session.key, state: { _tag: 'Quiet', since: stamp(value.start) } },
      { staff: staff.key, session: session.key, state: { _tag: 'Gone', since: stamp(value.start) } },
    ]
    expect(notAnswering(rows).map(({ state }) => state._tag)).toEqual(['Quiet', 'Gone'])
    const warnings = hostWarnings(value.project, value.events, new Map(),
      stamp(value.start + HEARTBEAT_MS), value.guidance)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.state._tag).toBe('Quiet')
  })))
