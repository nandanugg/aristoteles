import { describe, expect, test } from 'bun:test'
import { DateTime, Effect, Result, Schema } from 'effect'
import { recordSessionUsage, observeSession, readOpenProject } from '../../actions/staff-session.ts'
import {
  Staff, staffedIn, StoredEvent, Subscription, Timestamp, TokenCount, ReadPosition, Rationale, refuse,
  type EventNumber, type Of, type Project, type Subscription as SubscriptionValue,
} from '../../schema/project.ts'
import { applyEvent } from '../../state/project.ts'
import type { Journal } from '../../services/project.ts'
import {
  host, open, owner, ownerInput, pipeline, session, staff, startSession, withJournal,
} from '../../../src/store/project.probe.ts'
import { projectUsageWords } from '../../../adapters/cli/commands/project.ts'
import { staffingRows } from './staff-rows.ts'
import { estimateWords, usageEstimate, usageOf } from './usage.ts'

const subscription = (sessions: unknown, estimate: unknown): SubscriptionValue =>
  Schema.decodeUnknownSync(Subscription)({
    key: 'subscription:local', provider: 'local', account: 'test', plan: 'fixed',
    usageWindow: 300, sessions, estimate,
  })

const opened = (path: string, plan: SubscriptionValue) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* ownerInput(journal, {
    read: 0, line: 'Project', move: 'open', input: {
      owner, roles: [host, pipeline], staff: Schema.encodeSync(Staff)(staff), subscription: plan,
    },
  })
  return { journal, project: created.state, staffedIn: staffedIn(created.state) }
})

const withLiveSession = (journal: Journal, project: Project, staffedIn: Of<typeof EventNumber>) =>
  startSession(journal, project, {
    key: session.key, staff: staff.key, pane: session.pane, staffedIn,
  })

// A session observation with a chosen instant, so the window share has a measured length.
// The engine's own action stamps DateTime.now; the derivation reads the event.
const appendAt = (
  journal: Journal, project: Project,
  move: { readonly from: 'Live' | 'Paused'; readonly input: unknown },
  at: Of<typeof Timestamp>,
) => journal.transact((_events, number) => {
  const entry = {
    line: 'Session' as const, key: session.key, move: 'next' as const, ...move,
    number, actor: { _tag: 'Human' as const }, read: project.read, at,
  }
  if (!Schema.is(StoredEvent)(entry))
    return Result.fail(refuse('InvalidInput', Rationale.make('The test event is invalid.')))
  return Result.map(applyEvent(project, entry), (state) => ({ event: entry, following: [], state }))
})

const endAt = (
  journal: Journal, project: Project, at: Of<typeof Timestamp>, tokens: number,
) => appendAt(journal, project, {
  from: 'Live',
  input: { observed: { _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(tokens) } } },
}, at)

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
      const recorded = yield* recordSessionUsage(
        journal, yield* readOpenProject(journal), session.key, TokenCount.make(1200))
      const view = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      expect(view.sessions.get(session.key)).toMatchObject({
        _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(1200) },
      })
      // One observation, no invented usage record: the journal gained the full session count
      // of the commit and nothing else.
      expect(events.length).toBe(beforeEvents.length + 1 + recorded.following.length)
      expect(recorded.event).toMatchObject({ line: 'Session', key: session.key, from: 'Live', move: 'next',
        input: { observed: { _tag: 'Ended', usage: { _tag: 'Reported', tokens: 1200 } } } })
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
})
