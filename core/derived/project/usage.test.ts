import { describe, expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  Staff, staffedIn, Subscription, type EventNumber, type Of, type Project, type Subscription as SubscriptionValue,
} from '../../schema/project.ts'
import type { Journal } from '../../services/project.ts'
import {
  host, open, owner, ownerInput, pipeline, session, staff, startSession, withJournal,
} from '../../../src/store/project.probe.ts'
import { usageEstimate, usageWords } from './usage.ts'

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

describe('the staffing view’s usage estimate over real session records', () => {
  test('no sessions in use says No estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { project } = yield* opened(path, plan)
      expect(usageEstimate(project, plan)).toEqual({ _tag: 'NoEstimate' })
      expect(usageWords(project, plan)).toBe('No estimate')
    })))))

  test('sessions in use show their measured share and the session evidence', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      const started = yield* withLiveSession(journal, project, basis)
      const estimate = usageEstimate(started.state, plan)
      expect(estimate._tag).toBe('Estimated')
      if (estimate._tag === 'Estimated') {
        expect(Number(estimate.share)).toBe(0.5)
        expect(String(estimate.why)).toBe(
          '1 of 2 sessions in use in its 300-minute window, measured from the journal’s session records',
        )
      }
      expect(usageWords(started.state, plan)).toBe(
        '50% of the usage window · 1 of 2 sessions in use in its 300-minute window, ' +
        'measured from the journal’s session records',
      )
    })))))

  test('a recorded subscription estimate keeps its own share and why', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.375, why: 'Observed against the named workload.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      const started = yield* withLiveSession(journal, project, basis)
      expect(usageEstimate(started.state, plan)).toEqual(plan.estimate)
      expect(usageWords(started.state, plan)).toBe(
        '37.5% of the usage window · Observed against the named workload.',
      )
    })))))

  test('unlimited sessions have no window allowance to measure', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Unlimited' }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      const started = yield* withLiveSession(journal, project, basis)
      expect(usageEstimate(started.state, plan)).toEqual({ _tag: 'NoEstimate' })
      expect(usageWords(started.state, plan)).toBe('No estimate')
    })))))
})
