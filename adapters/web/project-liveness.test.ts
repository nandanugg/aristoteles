import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { DateTime, Effect } from 'effect'
import { observeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import {
  HEARTBEAT_MS, ProcessId,
  type LivenessObservation, type LivenessRecord,
} from '../../core/derived/project/liveness.ts'
import { journalGuidance } from '../../core/services/project.ts'
import {
  HostWait, Name, ProjectName, ReadPosition, RetryLimit, staffedIn,
  type Of, type Project, type ProposalValue, type StaffKey, type StaffSessionKey, type StoredEvent,
  type Timestamp,
} from '../../core/schema/project.ts'
import {
  open, session, staff, startSession, startTestServer, withJournal,
} from '../../src/store/project.probe.ts'
import { sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { setLivenessWait } from '../live/liveness.ts'
import { livenessReport, observeLiveness } from './project-liveness.ts'

type WatcherDependencies = NonNullable<Parameters<typeof observeLiveness>[6]>
type WatcherProbe = NonNullable<WatcherDependencies['probe']>

const stamp = (milliseconds: number): Of<typeof Timestamp> => DateTime.makeUnsafe(milliseconds)
const iso = (milliseconds: number): string => new Date(milliseconds).toISOString()
const nameOf = (path: string): ProjectName => ProjectName.make(basename(path))

type Fixture = Readonly<{
  readonly path: string
  readonly dir: string
  readonly name: ProjectName
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly start: number
}>

const withLiveProject = <A>(run: (fixture: Fixture) => Promise<A> | A) =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    const name = nameOf(path)
    const fixture = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const project = yield* sharedStaffing(journal)
      yield* startSession(journal, project, {
        key: session.key, staff: staff.key, address: session.address, staffedIn: staffedIn(project),
      })
      const view = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const started = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      if (started === undefined) throw new Error('Missing live session start')
      return {
        path, dir, name, project: view, events,
        guidance: journalGuidance(journal).snapshot(), start: started.at.epochMilliseconds,
      }
    })))
    return await run(fixture)
  })

const withOpenProject = <A>(
  run: (fixture: Omit<Fixture, 'start'>) => Promise<A> | A,
) => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const name = nameOf(path)
  const fixture = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* sharedStaffing(journal)
    const project = yield* readOpenProject(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    return { path, dir, name, project, events, guidance: journalGuidance(journal).snapshot() }
  })))
  return await run(fixture)
})

const record = (
  at: number,
  options: Readonly<{ wait?: LivenessRecord['wait']; observed?: LivenessRecord['observed'] }> = {},
): LivenessRecord => ({
  staff: staff.key, session: session.key, at: stamp(at),
  wait: options.wait ?? { _tag: 'None' },
  observed: options.observed ?? { _tag: 'None' },
})

const recordsOf = (...items: readonly LivenessRecord[]): Map<Of<typeof StaffSessionKey>, LivenessRecord> =>
  new Map(items.map((item) => [item.session, item]))

const watch = (
  fixture: Fixture,
  now: number,
  records: Map<Of<typeof StaffSessionKey>, LivenessRecord>,
  options: Readonly<{
    readonly guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>
    readonly probe?: WatcherProbe
  }> = {},
) => {
  let probes = 0
  const recorded: Array<Readonly<{
    readonly staff: Of<typeof StaffKey>
    readonly session: Of<typeof StaffSessionKey>
    readonly result: LivenessObservation
    readonly at: Of<typeof Timestamp>
  }>> = []
  observeLiveness(fixture.dir, fixture.name, fixture.project,
    options.guidance ?? fixture.guidance, stamp(now), {}, {
      read: (_dir, _name, key) => records.get(key) ?? null,
      probe: (dir, name, addressed, vars, at) => {
        probes += 1
        return options.probe === undefined
          ? { at, result: { _tag: 'Ended' } }
          : options.probe(dir, name, addressed, vars, at)
      },
      record: (_dir, _name, member, key, result, at) => {
        recorded.push({ staff: member, session: key, result, at })
        const existing = records.get(key)
        const written: LivenessRecord = {
          staff: member, session: key, at: existing?.at ?? at,
          wait: existing?.wait ?? { _tag: 'None' },
          observed: { _tag: 'Present', at, result },
        }
        records.set(key, written)
        return written
      },
    })
  return { probes, recorded }
}

const gitInit = (dir: string) => {
  mkdirSync(dir, { recursive: true })
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
}

const journalState = (area: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(area, 'Read')
  const project = yield* readOpenProject(journal)
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  return {
    read: project.read,
    events: events.map((event) => ({ number: event.number, line: event.line, move: event.move })),
  }
})))

test('livenessReport encodes Active with its last activity as an ISO timestamp', () =>
  withLiveProject(async ({ project, events, guidance, start }) => {
    expect(await livenessReport(project, events, new Map(), stamp(start + 1_000), guidance).json()).toEqual({
      staff: { [String(staff.key)]: { _tag: 'Active', at: iso(start) } },
    })
  }))

test('livenessReport encodes Waiting with its alive wait pid', () =>
  withLiveProject(async ({ project, events, guidance, start }) => {
    const pid = ProcessId.make(4242)
    const records = recordsOf(record(start, { wait: { _tag: 'Waiting', pid, at: stamp(start) } }))
    expect(await livenessReport(project, events, records, stamp(start + 20 * 60_000), guidance, () => true).json())
      .toEqual({ staff: { [String(staff.key)]: { _tag: 'Waiting', pid: 4242 } } })
  }))

test('livenessReport encodes Quiet with the start of the silence', () =>
  withLiveProject(async ({ project, events, guidance, start }) => {
    expect(await livenessReport(project, events, new Map(), stamp(start + HEARTBEAT_MS), guidance).json()).toEqual({
      staff: { [String(staff.key)]: { _tag: 'Quiet', since: iso(start) } },
    })
  }))

test('livenessReport encodes Gone with the start of the silence after an Ended observation', () =>
  withLiveProject(async ({ project, events, guidance, start }) => {
    const seenAt = start + 10 * 60_000
    const records = recordsOf(record(start, {
      observed: { _tag: 'Present', at: stamp(seenAt), result: { _tag: 'Ended' } },
    }))
    expect(await livenessReport(project, events, records, stamp(seenAt), guidance).json()).toEqual({
      staff: { [String(staff.key)]: { _tag: 'Gone', since: iso(start) } },
    })
  }))

test('observer skips a live staff before the host wait has passed', () =>
  withLiveProject((fixture) => {
    const records = recordsOf(record(fixture.start))
    const result = watch(fixture, fixture.start + 9 * 60_000, records)
    expect(result.probes).toBe(0)
    expect(result.recorded).toHaveLength(0)
  }))

test('observer throttles repeated probes until another host wait passes', () =>
  withLiveProject((fixture) => {
    const records = recordsOf(record(fixture.start))
    const first = watch(fixture, fixture.start + 10 * 60_000, records)
    expect(first.probes).toBe(1)
    expect(first.recorded).toHaveLength(1)
    expect(first.recorded[0]?.result).toEqual({ _tag: 'Ended' })
    const throttled = watch(fixture, fixture.start + 15 * 60_000, records)
    expect(throttled.probes).toBe(0)
    const dueAgain = watch(fixture, fixture.start + 20 * 60_000, records)
    expect(dueAgain.probes).toBe(1)
  }))

test('observer uses the host wait from the project settings', () =>
  withLiveProject((fixture) => {
    const guidance = new Map(fixture.guidance)
    guidance.set(Name.make('Settings/settings@1'), {
      _tag: 'Settings', retryLimit: RetryLimit.make(1), hostWait: HostWait.make(2),
    } satisfies ProposalValue)
    const records = recordsOf(record(fixture.start))
    const result = watch(fixture, fixture.start + 2 * 60_000, records, { guidance })
    expect(result.probes).toBe(1)
  }))

test('observer probes a paused latest session', () =>
  withLiveProject(async (fixture) => {
    const paused = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(fixture.path)
      const live = yield* readOpenProject(journal)
      yield* observeSession(journal, live, session.key, 'Paused')
      const project = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      return { project, events }
    })))
    const records = recordsOf(record(fixture.start))
    const result = watch({ ...fixture, ...paused }, fixture.start + 10 * 60_000, records)
    expect(result.probes).toBe(1)
  }))

test('observer does not probe a staff whose latest session has ended', () =>
  withLiveProject(async (fixture) => {
    const ended = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(fixture.path)
      const live = yield* readOpenProject(journal)
      yield* observeSession(journal, live, session.key, 'Ended')
      const project = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      return { project, events }
    })))
    const records = recordsOf(record(fixture.start))
    const result = watch({ ...fixture, ...ended }, fixture.start + 20 * 60_000, records)
    expect(result.probes).toBe(0)
  }))

test('observer contains a failing probe without recording an observation', () =>
  withLiveProject((fixture) => {
    const records = recordsOf(record(fixture.start))
    const failProbe: WatcherProbe = () => {
      throw new Error('probe failed')
    }
    const result = watch(fixture, fixture.start + 10 * 60_000, records, { probe: failProbe })
    expect(result.probes).toBe(1)
    expect(result.recorded).toHaveLength(0)
  }))

test('GET /api/project/liveness returns an empty no-store staff map for a project with no live session', () =>
  withOpenProject(async (fixture) => {
    gitInit(fixture.dir)
    const server = await startTestServer(fixture.path, {}, 0)
    try {
      const response = await fetch(new URL('/api/project/liveness', server.url))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ staff: {} })
    } finally { server.stop() }
  }))

test('GET /api/project/liveness returns an empty no-store staff map before a project is opened', () =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    gitInit(dir)
    const server = await startTestServer(path, {}, 0)
    try {
      const response = await fetch(new URL('/api/project/liveness', server.url))
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(await response.json()).toEqual({ staff: {} })
    } finally { server.stop() }
  }))

test('GET /api/project/liveness returns each live staff row encoded', () =>
  withLiveProject(async (fixture) => {
    gitInit(fixture.dir)
    const server = await startTestServer(fixture.path, {}, 0)
    try {
      const response = await fetch(new URL('/api/project/liveness', server.url))
      expect(response.status).toBe(200)
      const body = await response.json() as {
        readonly staff: Readonly<Record<string, { readonly _tag: string; readonly at?: string }>>
      }
      expect(Object.keys(body.staff)).toEqual([String(staff.key)])
      const row = body.staff[String(staff.key)]
      expect(row?._tag).toBe('Active')
      expect(row?.at).toBe(iso(fixture.start))
    } finally { server.stop() }
  }))

test('GET /api/project/liveness returns Waiting for an alive wait pid from the liveness record', () =>
  withLiveProject(async (fixture) => {
    gitInit(fixture.dir)
    const pid = ProcessId.make(process.pid)
    setLivenessWait(fixture.dir, fixture.name, session.staff, session.key, pid, stamp(Date.now()))
    const server = await startTestServer(fixture.path, {}, 0)
    try {
      const response = await fetch(new URL('/api/project/liveness', server.url))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        staff: { [String(staff.key)]: { _tag: 'Waiting', pid: process.pid } },
      })
    } finally { server.stop() }
  }))

test('GET /api/project/liveness leaves the journal read position and events unchanged', () =>
  withLiveProject(async (fixture) => {
    gitInit(fixture.dir)
    const server = await startTestServer(fixture.path, {}, 0)
    try {
      const before = await journalState(fixture.path)
      const response = await fetch(new URL('/api/project/liveness', server.url))
      expect(response.status).toBe(200)
      await response.json()
      expect(await journalState(fixture.path)).toEqual(before)
    } finally { server.stop() }
  }))
