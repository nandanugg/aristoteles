import { describe, expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { DateTime, Effect, Result, Schema } from 'effect'
import { reportSessionUsage, observeSession, readOpenProject } from '../../actions/staff-session.ts'
import { staffedIn, StoredEvent, Subscription, Timestamp, TokenCount, ReadPosition, Rationale, refuse,
  StaffSessionKey, liveSession,
  type EventNumber, type Of, type Project, type Subscription as SubscriptionValue,
  Staff } from '../../schema/project.ts'
import { applyEvent } from '../../state/project.ts'
import type { Journal } from '../../services/project.ts'
import {
  host, open, owner, ownerInput, pipeline, session, staff, startSession, withJournal,
} from '../../../src/store/project.probe.ts'
import { projectUsageWords } from '../../../adapters/cli/commands/project.ts'
import { staffSessionOperations, type Sessions } from '../../../adapters/live/staff-session.ts'
import { sessionUpdateWords } from '../../../adapters/words/project.ts'
import { staffingRows } from './staff-rows.ts'
import { estimateWords, usageEstimate, usageOf } from './usage.ts'

const subscription = (sessions: unknown, estimate: unknown): SubscriptionValue =>
  Schema.decodeUnknownSync(Subscription)({
    key: 'subscription:local', account: 'test', plan: 'fixed',
    usageWindow: 300, sessions, estimate,
  })

const opened = (path: string, plan: SubscriptionValue) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* ownerInput(journal, {
    read: 0, line: 'Project', move: 'open', input: {
      owner, roles: { host, pipeline, work: [] }, staff: Schema.encodeSync(Staff)(staff), subscription: plan,
    },
  })
  return { journal, project: created.state, staffedIn: staffedIn(created.state) }
})

const withLiveSession = (journal: Journal, project: Project, staffedIn: Of<typeof EventNumber>) =>
  startSession(journal, project, {
    key: session.key, staff: staff.key, address: session.address, staffedIn,
  })

// A session observation with a chosen instant, so the window share has a measured length.
// The engine's own action stamps DateTime.now; the derivation reads the event.
const appendAt = (
  journal: Journal, project: Project,
  move: { readonly from: 'Starting' | 'Live' | 'Paused'; readonly input: unknown },
  at: Of<typeof Timestamp>,
  key: Of<typeof StaffSessionKey> = session.key,
) => journal.transact((_events, number) => {
  const entry = {
    line: 'Session' as const, key, move: 'next' as const, ...move,
    number, actor: { _tag: 'Human' as const }, read: project.read, at,
  }
  if (!Schema.is(StoredEvent)(entry))
    return Result.fail(refuse('InvalidInput', Rationale.make('The test event is invalid.')))
  return Result.map(applyEvent(project, entry), (state) => ({ event: entry, following: [], state }))
})

const endAt = (
  journal: Journal, project: Project, at: Of<typeof Timestamp>, tokens: number,
  key: Of<typeof StaffSessionKey> = session.key,
) => appendAt(journal, project, {
  from: 'Live',
  input: { observed: { _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(tokens) } } },
}, at, key)

// A second session starts at a chosen instant: the checked action stamps the wall clock,
// so a test that needs a later read event opens the session through the fold directly.
const startAt = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>, at: Of<typeof Timestamp>,
) => journal.transact((_events, number) => {
  const entry = {
    line: 'Session' as const, key, move: 'open' as const, from: null,
    number, actor: { _tag: 'Human' as const }, read: project.read, at,
    input: { staff: staff.key, staffedIn: staffedIn(project) },
  }
  if (!Schema.is(StoredEvent)(entry))
    return Result.fail(refuse('InvalidInput', Rationale.make('The test event is invalid.')))
  return Result.map(applyEvent(project, entry), (state) => ({ event: entry, following: [], state }))
})

describe('the staffing view’s usage derivation', () => {
  test('a recorded usage estimate is the fallback when no session reported tokens', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.375, why: 'Observed against the named workload.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const view = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      expect(usageEstimate(view, plan, events)).toEqual(plan.estimate)
      expect(String(estimateWords(usageEstimate(view, plan, events))))
        .toBe('37.5% of the usage window · Observed against the named workload.')
    })))))

  test('an ended session without a report keeps the plan’s own estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.375, why: 'Observed against the named workload.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      yield* observeSession(journal, yield* readOpenProject(journal), session.key, 'Ended')
      const view = yield* readOpenProject(journal)
      expect(view.sessions.get(session.key)).toMatchObject({
        _tag: 'Ended', usage: { _tag: 'NotReported' },
      })
      const [row] = usageOf(view, yield* journal.eventsAfter(ReadPosition.make(0)))
      expect(row?.models).toEqual([])
      expect(row?.tokens).toBe(TokenCount.make(0))
      expect(row?.estimate).toEqual(plan.estimate)
      expect(String(estimateWords(row?.estimate)))
        .toBe('37.5% of the usage window · Observed against the named workload.')
    })))))

  test('an ended session with no report keeps No estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      yield* observeSession(journal, yield* readOpenProject(journal), session.key, 'Ended')
      const view = yield* readOpenProject(journal)
      expect(view.sessions.get(session.key)).toMatchObject({ _tag: 'Ended', usage: { _tag: 'NotReported' } })
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const [row] = usageOf(view, events)
      expect(row?.models).toEqual([])
      expect(row?.estimate).toEqual({ _tag: 'NoEstimate' })
      expect(String(estimateWords(row?.estimate))).toBe('No estimate')
      const staffed = staffingRows(view, events).find((candidate) => candidate._tag === 'Staffed')
      expect(staffed?._tag === 'Staffed' ? staffed.estimate : undefined).toEqual({ _tag: 'NoEstimate' })
    })))))

  test('a reported total changes the per-model view and the estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const before = yield* readOpenProject(journal)
      const beforeEvents = yield* journal.eventsAfter(ReadPosition.make(0))
      expect(usageOf(before, beforeEvents)[0]?.models).toEqual([])
      yield* observeSession(journal, before, session.key, 'Ended')
      const recorded = yield* reportSessionUsage(
        journal, yield* readOpenProject(journal), session.key, TokenCount.make(1200))
      const view = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      expect(view.sessions.get(session.key)).toMatchObject({
        _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(1200) },
      })
      // One observation, no invented usage record: the journal gained the full session count
      // of the commit and nothing else.
      expect(events.length).toBe(beforeEvents.length + 2 + recorded.following.length)
      expect(recorded.event).toMatchObject({ line: 'Session', key: session.key, from: 'Ended', move: 'report',
        input: { usage: { _tag: 'Reported', tokens: 1200 } } })
      expect(recorded.following).toEqual([])
      const [row] = usageOf(view, events)
      expect(row?.models).toEqual([{ model: staff.model, tokens: TokenCount.make(1200) }])
      expect(row?.tokens).toBe(TokenCount.make(1200))
      const estimate = row?.estimate
      expect(estimate?._tag).toBe('Estimated')
      expect(String(estimateWords(estimate))).toContain('1200 tokens')
      expect(String(estimateWords(estimate))).toContain('% of the usage window')
      // The page's staff rows and the CLI print the one derivation.
      const staffed = staffingRows(view, events).find((candidate) => candidate._tag === 'Staffed')
      expect(staffed?._tag === 'Staffed' ? String(estimateWords(staffed.estimate)) : undefined)
        .toBe(String(estimateWords(estimate)))
      const words = projectUsageWords(view, events).map(String)
      expect(words).toContain(`  ${staff.model} · 1200 tokens`)
      expect(words).toContain(`  Estimate ${estimateWords(estimate!)}`)
    })))))

  test('an automatic pause report survives a resume and feeds the page and CLI derivation', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.375, why: 'The plan author’s own guess.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      let fact: 'Running' | 'Paused' | 'Ended' = 'Paused'
      const provider: Sessions = {
        reconcile: () => Effect.void,
        launch: () => Effect.succeed(null),
        stop: () => Effect.void,
        observe: () => Effect.sync(() => fact),
        watch: () => Effect.succeed('Unavailable'),
        answer: () => Effect.succeed('Unavailable'),
        child: () => Effect.void,
      }
      let reads = 0
      const operations = staffSessionOperations(dirname(dirname(path)), journal, provider, undefined,
        () => ({ _tag: 'Reported', tokens: TokenCount.make(reads++ === 0 ? 640 : 700) }))
      const paused = yield* operations.observe(session.key)
      expect(paused?.state.sessions.get(session.key)).toMatchObject({
        _tag: 'Paused', usage: { _tag: 'Reported', tokens: TokenCount.make(640) },
      })
      const atPause = usageOf(paused!.state, yield* journal.eventsAfter(ReadPosition.make(0)))
      expect(atPause[0]?.models).toEqual([{ model: staff.model, tokens: TokenCount.make(640) }])
      // A resume drops the usage field from the session record; the event report must keep
      // the measured total in the derivation instead of reviving the plan's guess.
      fact = 'Running'
      const resumed = yield* operations.observe(session.key)
      expect(resumed?.state.sessions.get(session.key)?._tag).toBe('Live')
      const resumedEvents = yield* journal.eventsAfter(ReadPosition.make(0))
      const resumedRow = usageOf(resumed!.state, resumedEvents)[0]
      expect(resumedRow?.models).toEqual([{ model: staff.model, tokens: TokenCount.make(640) }])
      const resumedEstimate = usageEstimate(resumed!.state, plan, resumedEvents)
      expect(resumedEstimate).not.toEqual(plan.estimate)
      expect(String(estimateWords(resumedEstimate))).toContain('640 tokens')
      expect(String(estimateWords(resumedEstimate))).not.toContain('plan author')
      fact = 'Ended'
      const ended = yield* operations.observe(session.key)
      expect(ended?.state.sessions.get(session.key)).toMatchObject({
        _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(700) },
      })
      const view = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const [row] = usageOf(view, events)
      expect(row?.models).toEqual([{ model: staff.model, tokens: TokenCount.make(700) }])
      const estimate = usageEstimate(view, plan, events)
      expect(String(estimateWords(estimate))).toContain('700 tokens')
      const staffed = staffingRows(view, events).find((candidate) => candidate._tag === 'Staffed')
      expect(staffed?._tag === 'Staffed' ? String(estimateWords(staffed.estimate)) : undefined)
        .toBe(String(estimateWords(estimate)))
      expect(projectUsageWords(view, events).map(String)).toContain(`  ${staff.model} · 700 tokens`)
    })))))

  test('a reported span entirely before the window measures 0%, never the plan estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.375, why: 'The plan author’s own guess.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const live = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      expect(live).toBeDefined()
      const start = live!.at.epochMilliseconds
      const ended = yield* endAt(journal, yield* readOpenProject(journal),
        DateTime.makeUnsafe(start + 10 * 60_000), 777)
      // A later session start moves the read event 1000 minutes on: the 10-minute report now
      // lies entirely before the subscription's 300-minute window.
      yield* startAt(journal, ended.state, StaffSessionKey.make('session:' + '2'.repeat(32)),
        DateTime.makeUnsafe(start + 1000 * 60_000))
      const view = yield* readOpenProject(journal)
      const [row] = usageOf(view, yield* journal.eventsAfter(ReadPosition.make(0)))
      // The real tokens still show; only the measured share may speak for the window.
      expect(row?.models).toEqual([{ model: staff.model, tokens: TokenCount.make(777) }])
      expect(row?.tokens).toBe(TokenCount.make(777))
      expect(row?.estimate).toMatchObject({ _tag: 'Estimated', share: 0 })
      expect(row?.estimate).not.toEqual(plan.estimate)
      expect(String(estimateWords(row?.estimate))).toContain('0% of the usage window')
      expect(String(estimateWords(row?.estimate))).not.toContain('plan author')
      // An empty-events default has no window evidence either, but the report still blocks
      // the plan's guess instead of reviving it through the missing read event.
      expect(usageOf(view)[0]?.estimate).toMatchObject({ _tag: 'Estimated', share: 0 })
    })))))

  test('the window share is measured from the observation events', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const live = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      expect(live).toBeDefined()
      const at = DateTime.makeUnsafe(live!.at.epochMilliseconds + 30 * 60_000)
      yield* endAt(journal, yield* readOpenProject(journal), at, 900)
      const view = yield* readOpenProject(journal)
      const [row] = usageOf(view, yield* journal.eventsAfter(ReadPosition.make(0)))
      expect(row?.estimate).toMatchObject({ _tag: 'Estimated', share: 0.1 })
      expect(String(estimateWords(row?.estimate)))
        .toBe('10% of the usage window · 1 session reported 900 tokens over 30 of its 300-minute window')
    })))))

  test('a paused gap is not measured usage', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const live = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      expect(live).toBeDefined()
      const start = live!.at.epochMilliseconds
      const at = (minutes: number) => DateTime.makeUnsafe(start + minutes * 60_000)
      let state = yield* readOpenProject(journal)
      state = (yield* appendAt(journal, state, {
        from: 'Live', input: { observed: { _tag: 'Paused', usage: { _tag: 'NotReported' } } },
      }, at(10))).state
      state = (yield* appendAt(journal, state, {
        from: 'Paused', input: { observed: { _tag: 'Live' } },
      }, at(20))).state
      const ended = yield* endAt(journal, state, at(40), 777)
      // Ten running minutes before the pause and twenty after it; the ten-minute pause is not
      // measured usage even though the session spanned forty minutes.
      const [row] = usageOf(ended.state, yield* journal.eventsAfter(ReadPosition.make(0)))
      expect(row?.estimate).toMatchObject({ _tag: 'Estimated', share: 0.1 })
      expect(String(estimateWords(row?.estimate)))
        .toBe('10% of the usage window · 1 session reported 777 tokens over 30 of its 300-minute window')
    })))))

  test('a zero-length measured span is 0%, not a fallback', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.5, why: 'The plan author’s own guess.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const live = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      expect(live).toBeDefined()
      // A report is measured usage even when its running span never advances the clock.
      const ended = yield* endAt(journal, yield* readOpenProject(journal), live!.at, 1200)
      const [row] = usageOf(ended.state, yield* journal.eventsAfter(ReadPosition.make(0)))
      expect(row?.estimate).toMatchObject({ _tag: 'Estimated', share: 0 })
      expect(String(estimateWords(row?.estimate)))
        .toBe('0% of the usage window · 1 session reported 1200 tokens over 0 of its 300-minute window')
    })))))

  test('concurrent reported spans count each window minute once', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const live = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      expect(live).toBeDefined()
      const start = live!.at.epochMilliseconds
      const at = (minutes: number) => DateTime.makeUnsafe(start + minutes * 60_000)
      // The first session runs 0–20; the second opens at 10 and runs to 30. The spans
      // overlap for ten minutes, so the merged measured length is 30, not 40.
      const firstEnded = yield* endAt(journal, yield* readOpenProject(journal), at(20), 900)
      const other = StaffSessionKey.make('session:' + '2'.repeat(32))
      const secondOpened = yield* startAt(journal, firstEnded.state, other, at(10))
      const secondLive = yield* appendAt(journal, secondOpened.state,
        { from: 'Starting', input: { address: session.address } }, at(10), other)
      const secondEnded = yield* endAt(journal, secondLive.state, at(30), 777, other)
      const [row] = usageOf(secondEnded.state, yield* journal.eventsAfter(ReadPosition.make(0)))
      expect(row?.models).toEqual([{ model: staff.model, tokens: TokenCount.make(1677) }])
      expect(row?.tokens).toBe(TokenCount.make(1677))
      expect(row?.estimate).toMatchObject({ _tag: 'Estimated', share: 0.1 })
      expect(String(estimateWords(row?.estimate)))
        .toBe('10% of the usage window · 2 sessions reported 1677 tokens over 30 of its 300-minute window')
    })))))

  test('session observation words name the phase and the reported total', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      yield* withLiveSession(journal, project, basis)
      const live = liveSession(yield* readOpenProject(journal), session.key)
      expect(live).toBeDefined()
      if (!live) return
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const starting = events.findLast((event) => event.line === 'Session' && event.key === session.key &&
        event.from === 'Starting' && event.move === 'next')
      expect(starting).toBeDefined()
      const at = (minutes: number) => DateTime.makeUnsafe(starting!.at.epochMilliseconds + minutes * 60_000)
      const paused = yield* appendAt(journal, yield* readOpenProject(journal), {
        from: 'Live',
        input: { observed: { _tag: 'Paused', usage: { _tag: 'Reported', tokens: TokenCount.make(300) } } },
      }, at(10))
      const resumed = yield* appendAt(journal, paused.state, {
        from: 'Paused', input: { observed: { _tag: 'Live' } },
      }, at(20))
      const ended = yield* endAt(journal, resumed.state, at(30), 777)
      const words = [paused, resumed, ended].map(({ event }) =>
        String(sessionUpdateWords(ended.state, live, event)))
      expect(words).toEqual([
        `Event ${paused.event.number} · Session ${session.key} · Paused · 300 tokens.`,
        `Event ${resumed.event.number} · Session ${session.key} · Live.`,
        `Event ${ended.event.number} · Session ${session.key} · Ended · 777 tokens.`,
      ])
      expect(words.join('\n')).not.toContain('[object Object]')
    })))))
})
