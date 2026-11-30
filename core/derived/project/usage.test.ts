import { describe, expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  Staff, staffedIn, Subscription, type EventNumber, type Of, type Project, type Subscription as SubscriptionValue,
} from '../../schema/project.ts'
import type { Journal } from '../../services/project.ts'
import {
  host, open, owner, ownerInput, pipeline, session, staff, startSession, withJournal,
} from '../../../src/store/project.probe.ts'
import { estimateWords, usageEstimate } from './usage.ts'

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

describe('the staffing view’s usage estimate', () => {
  test('shows the subscription’s recorded estimate and its why verbatim', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription(
        { _tag: 'Limited', max: 2 },
        { _tag: 'Estimated', share: 0.375, why: 'Observed against the named workload.' },
      )
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      const started = yield* withLiveSession(journal, project, basis)
      expect(usageEstimate(started.state, plan)).toEqual(plan.estimate)
      expect(String(estimateWords(plan.estimate))).toBe('37.5% of the window · Observed against the named workload.')
    })))))

  test('a session in use is not a window share: No estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { journal, project, staffedIn: basis } = yield* opened(path, plan)
      const started = yield* withLiveSession(journal, project, basis)
      expect(usageEstimate(started.state, plan)).toEqual({ _tag: 'NoEstimate' })
      expect(String(estimateWords(usageEstimate(started.state, plan)))).toBe('No estimate')
    })))))

  test('no recorded estimate and no sessions says No estimate', () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const plan = subscription({ _tag: 'Limited', max: 2 }, { _tag: 'NoEstimate' })
      const { project } = yield* opened(path, plan)
      expect(usageEstimate(project, plan)).toEqual({ _tag: 'NoEstimate' })
      expect(String(estimateWords(undefined))).toBe('No estimate')
    })))))
})
