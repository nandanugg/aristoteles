import { expect, spyOn, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Deferred, Effect, Fiber, Result, Schema } from 'effect'
import { syncGuidance } from './project.ts'
import { runProjectCli } from '../../adapters/cli/project.ts'
import { readProject } from './staff-session.ts'
import {
  activateTasks, promptDirection,
} from '../../src/store/task.probe.ts'
import { cliProposal, proposeSettings, settingsValue } from '../../src/store/proposal.probe.ts'
import { create, open, withJournal } from '../../src/store/project.probe.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import {
  Direction, EventNumber, HostWait, Name, Rationale, RetryLimit, ProposalKey, ReadPosition, Timestamp, refuse, versionKey, projectPicks,
  type Project, type Version,
} from '../schema/project.ts'

// A journal whose guidance store cannot mark a row Committed: the journal commit itself
// still succeeds, exactly as a failing store after a real commit does.
const failingCommit = (journal: Journal): Journal => ({
  ...journal,
  guidance: {
    ...journal.guidance,
    commit: () => Effect.fail(refuse('Unavailable', Rationale.make('The guidance store is unavailable.'))),
  },
})

const acceptedSettings = (journal: Journal, project: Project, key: ReturnType<typeof ProposalKey.make>) =>
  cliProposal(journal, project, { line: 'Proposal', key, move: 'accept', input: {} })

const acceptedDirection = (project: Project): Version => {
  const proposal = [...project.proposals.values()].findLast(({ phase, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction')
  if (proposal?.phase._tag !== 'Accepted' || proposal.subject.value._tag !== 'Direction')
    throw new Error('Missing an accepted direction')
  return { kind: 'Direction', name: proposal.subject.value.name, number: proposal.phase.number }
}

test('two projects share a version, a stale basis is refused, and sync follows the latest', () =>
  withJournal(async (pathA) => {
    const directory = dirname(dirname(pathA))
    const areaB = join(directory, '.work', 'b')
    const areaC = join(directory, '.work', 'c')
    const outcome = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
      const a = yield* open(pathA)
      const createdA = yield* create(a)
      const activeA = yield* activateTasks(a, createdA.state)
      const store = journalGuidance(a)
      const rows = ['Direction/Write a document', 'Staffing/staffing', 'Role/role:host', 'Role/role:pipeline']
        .map((key) => store.list().find((row) => `${row.kind}/${row.name}` === key)!)
      expect(rows.map((row) => Number(row.version))).toEqual([1, 1, 1, 1])
      const picked = rows.map((row) => ({ kind: row.kind, name: Name.make(row.name), number: row.version }))

      const b = yield* open(areaB)
      const createdB = yield* create(b)
      const pickKey = ProposalKey.make('proposal:pick')
      const line = { line: 'Proposal' as const, key: pickKey }
      const value = { _tag: 'Pick' as const, picked }
      const opened = yield* cliProposal(b, createdB.state, { ...line, move: 'open', input: {
        subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
      } })
      const submitted = yield* cliProposal(b, opened.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
      const acceptedPick = yield* cliProposal(b, submitted.state, { ...line, move: 'accept', input: {} })
      const directionKey = versionKey({ kind: 'Direction', name: Name.make('Write a document') })
      expect(projectPicks(acceptedPick.state).get(directionKey)).toMatchObject({ number: 1 })

      const nextValue = Schema.decodeUnknownSync(Direction)({ ...promptDirection, brief: 'A newer shared direction.' })
      const c = yield* open(areaC)
      const createdC = yield* create(c)
      const pickCKey = ProposalKey.make('proposal:pick-c')
      const pickCLine = { line: 'Proposal' as const, key: pickCKey }
      const pickCValue = { _tag: 'Pick' as const, picked }
      const cOpened = yield* cliProposal(c, createdC.state, { ...pickCLine, move: 'open', input: {
        subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: pickCValue,
      } })
      const cSubmitted = yield* cliProposal(c, cOpened.state, { ...pickCLine, move: 'submit',
        input: { value: pickCValue, risk: { _tag: 'None' } } })
      const cPicked = yield* cliProposal(c, cSubmitted.state, { ...pickCLine, move: 'accept', input: {} })
      const staleKey = ProposalKey.make('proposal:stale-direction')
      const staleLine = { line: 'Proposal' as const, key: staleKey }
      const staleOpened = yield* cliProposal(c, cPicked.state, { ...staleLine, move: 'open', input: {
        subject: { _tag: 'Onboarding' },
        previous: { _tag: 'Version', version: acceptedDirection(activeA) },
        value: nextValue,
      } })
      const staleSubmitted = yield* cliProposal(c, staleOpened.state, { ...staleLine, move: 'submit',
        input: { value: nextValue, risk: { _tag: 'None' } } })
      yield* store.append({
        kind: 'Direction', name: Name.make('Write a document'), value: nextValue,
        source: Name.make('project:a'), acceptedIn: EventNumber.make(Number(activeA.read) + 1),
        acceptedAt: Schema.decodeUnknownSync(Timestamp)('2026-12-13T00:00:00.000Z'),
      })
      expect(Number(store.latest('Direction', Name.make('Write a document'))?.version)).toBe(2)

      const before = (yield* b.eventsAfter(ReadPosition.make(0))).length
      const refused = yield* Effect.result(cliProposal(c, staleSubmitted.state, { ...staleLine, move: 'accept', input: {} }))
      expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
      const after = yield* b.eventsAfter(ReadPosition.make(0))
      const added = after.slice(before)
const synced = yield* syncGuidance(b)
      expect(['Synced', 'Current']).toContain(synced.status)
      const projectB = yield* readProject(b)
      expect(projectPicks(projectB).get(directionKey)).toMatchObject({ number: 2 })
      return { added, projectB }
    }))))
    if (Result.isFailure(outcome)) throw new Error(outcome.failure.why)
    rmSync(directory, { recursive: true, force: true })
  }))

test('work guidance list and show read the shared store', () => withJournal(async (path) => {
  const directory = dirname(dirname(path))
  const outcome = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* journalGuidance(journal).append({
      kind: 'Settings', name: Name.make('settings'), value: {
        _tag: 'Settings', retryLimit: RetryLimit.make(3), hostWait: HostWait.make(5),
      }, source: Name.make('project:cli'), acceptedIn: EventNumber.make(1),
      acceptedAt: Schema.decodeUnknownSync(Timestamp)('2026-12-13T00:00:00.000Z'),
    })
    return true
  }))))
  if (Result.isFailure(outcome)) throw new Error(outcome.failure.why)
  const run = async (argv: string[]) => {
    const out: string[] = []
    const err: string[] = []
    const status = await runProjectCli(argv, {
      cwd: directory, env: {}, out: (line) => out.push(line), err: (line) => err.push(line), isTTY: false,
    })
    return { status, out: out.join('\n'), err: err.join('\n') }
  }
  const list = await run(['guidance', 'list', '--noguide'])
  expect(list.status).toBe(0)
  expect(list.out).toContain('Settings/settings v1')
  const show = await run(['guidance', 'show', 'Settings/settings', '--noguide'])
  expect(show.status).toBe(0)
  expect(show.out).toContain('"version":1')
  expect(show.out).toContain('"retryLimit":3')
}))

test('a submit reports a guidance row the store could not mark Committed', () => withJournal(async (path) => {
  const reported: string[] = []
  const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    reported.push(String(chunk))
    return true
  }) as typeof process.stderr.write)
  const outcome = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const proposed = yield* proposeSettings(journal, active, settingsValue(2, 5))
    yield* acceptedSettings(failingCommit(journal), proposed.state, proposed.key)
    return journalGuidance(journal).pending()
  })))).finally(() => spy.mockRestore())
  if (Result.isFailure(outcome)) throw new Error(outcome.failure.why)
  expect(reported.join('')).toContain('Settings/settings v1 stays pending')
  expect(outcome.success.filter((row) => row.kind === 'Settings').map((row) => Number(row.version))).toContain(1)
}))

test("another project's sync settles a Pending row whose source journal committed", () => withJournal(async (pathA) => {
  const directory = dirname(dirname(pathA))
  const areaB = join(directory, '.work', 'b')
  const quiet = spyOn(process.stderr, 'write').mockImplementation((() => true) as typeof process.stderr.write)
  const outcome = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const a = yield* open(pathA)
    const opened = yield* create(a)
    const active = yield* activateTasks(a, opened.state)
    const proposed = yield* proposeSettings(a, active, settingsValue(2, 5))
    const accepted = yield* acceptedSettings(failingCommit(a), proposed.state, proposed.key)
    const pending = journalGuidance(a).pending().filter((row) => row.kind === 'Settings')
    const b = yield* open(areaB)
    yield* syncGuidance(b)
    const marked = journalGuidance(b).latest('Settings', Name.make('settings'))
    return { accepted, pending, marked, left: journalGuidance(b).pending() }
  })))).finally(() => quiet.mockRestore())
  if (Result.isFailure(outcome)) throw new Error(outcome.failure.why)
  const { accepted, pending, marked, left } = outcome.success
  expect(pending.map((row) => Number(row.version))).toEqual([1])
  expect(marked).toMatchObject({ status: 'Committed', acceptedIn: accepted.event.number })
  expect(Number(marked?.version)).toBe(1)
  expect(left).toEqual([])
}))

test("another project's sync leaves a row whose source is mid-commit", () => withJournal(async (pathA) => {
  const directory = dirname(dirname(pathA))
  const areaB = join(directory, '.work', 'b')
  const reported: string[] = []
  const spy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    reported.push(String(chunk))
    return true
  }) as typeof process.stderr.write)
  const outcome = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const a = yield* open(pathA)
    const opened = yield* create(a)
    const active = yield* activateTasks(a, opened.state)
    const proposed = yield* proposeSettings(a, active, settingsValue(2, 5))
    const reserved = yield* Deferred.make<void>()
    const proceed = yield* Deferred.make<void>()
    // A holds its commit lock from the reservation until the mark after its journal commit.
    // The gated journal waits with a Pending row before the acceptance transaction runs.
    const gated: Journal = {
      ...a,
      transact: (edit) => Effect.flatMap(Effect.sync(() => journalGuidance(a).pending().length > 0), (waiting) => waiting
        ? Effect.andThen(Deferred.succeed(reserved, undefined),
          Effect.andThen(Deferred.await(proceed), a.transact(edit)))
        : a.transact(edit)),
    }
    const accepting = yield* Effect.forkScoped(Effect.result(acceptedSettings(gated, proposed.state, proposed.key)))
    yield* Deferred.await(reserved)
    const pending = journalGuidance(a).pending().filter((row) => row.kind === 'Settings')
    const b = yield* open(areaB)
    yield* syncGuidance(b)
    const left = journalGuidance(b).pending().filter((row) => row.kind === 'Settings')
    yield* Deferred.succeed(proceed, undefined)
    const accepted = yield* Fiber.join(accepting)
    const marked = journalGuidance(b).latest('Settings', Name.make('settings'))
    return { accepted, pending, left, marked, after: journalGuidance(b).pending() }
  })))).finally(() => spy.mockRestore())
  if (Result.isFailure(outcome)) throw new Error(outcome.failure.why)
  const { accepted, pending, left, marked, after } = outcome.success
  // The row existed before B ran and B left it alone, saying nothing: A's lock was held.
  expect(pending.map((row) => Number(row.version))).toEqual([1])
  expect(left).toEqual(pending)
  expect(reported.join('')).toBe('')
  // A commits and marks the same row; the acceptance names the event its journal assigned.
  if (Result.isFailure(accepted)) throw new Error(accepted.failure.why)
  expect(marked).toMatchObject({ status: 'Committed', acceptedIn: accepted.success.event.number, version: 1 })
  expect(after).toEqual([])
}))

test('a sync deletes a Pending row whose source project folder is gone', () => withJournal(async (path) => {
  const outcome = await Effect.runPromise(Effect.scoped(Effect.result(Effect.gen(function* () {
    const journal = yield* open(path)
    const store = journalGuidance(journal)
    yield* store.reserve({
      kind: 'Settings', name: Name.make('settings'), value: settingsValue(2, 5),
      source: Name.make('gone@2026-12-13T00:00:00.000Z'),
      acceptedAt: Schema.decodeUnknownSync(Timestamp)('2026-12-13T00:00:00.000Z'),
    })
    expect(store.pending()).toHaveLength(1)
    yield* syncGuidance(journal)
    return { pending: store.pending(), latest: store.latestAny('Settings', Name.make('settings')) }
  }))))
  if (Result.isFailure(outcome)) throw new Error(outcome.failure.why)
  const { pending, latest } = outcome.success
  expect(pending).toEqual([])
  expect(latest).toBeUndefined()
}))
