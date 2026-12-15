import { DateTime, Result } from 'effect'
import {
  Rationale, Timestamp, TokenCount, BudgetMinutes, WindowShare, Markdown,
  Availability, ModelName, budgetSpent, noBudget, runLimit, runRoot,
  type Budget, type Of, type Project, type Staff, type StaffSession, type StaffSessionKey,
  type StoredEvent, type Subscription, type SubscriptionKey, type Task,
} from '../../schema/project.ts'
import { projectStaffing, staffOfSession, subscriptionOfSession } from '../../schema/project.ts'
import { addedAfter, addedBudget, noHistory, runOpenedAt, runSpentTokens, type History } from '../../state/history.ts'
import { foldWithHistory } from '../../state/project.ts'

// The recorded usage of one model under one subscription: the provider-reported total from
// each session's own Paused/Ended observation, summed. The model is the session's staff; the
// instant is the observation event, so neither is copied into a usage record.
export type ModelUsage = {
  readonly model: Of<typeof ModelName>
  readonly tokens: Of<typeof TokenCount>
}

// A run's budget as one meter: its limit (the declared budget plus every addBudget), what it
// used (tokens credited to this run, and wall minutes since its root opened), and whether it
// is spent. The fold keeps the same meter; this derivation reads it from the journal events
// or from the history the caller already folded.
export type RunSpend = Readonly<{
  readonly tokens: Of<typeof TokenCount>
  readonly minutes: Of<typeof BudgetMinutes>
}>
export type RunBudget = Readonly<{
  readonly limit: Budget
  readonly used: RunSpend
  readonly spent: Of<typeof Availability>
}>
const foldedHistory = (events: readonly StoredEvent[]): History => {
  const folded = foldWithHistory(events)
  return Result.isSuccess(folded) ? folded.success.history : noHistory
}
export const runBudgetStatus = (
  project: Project, task: Task, events: readonly StoredEvent[], now?: Of<typeof Timestamp>,
  history?: History,
): RunBudget => {
  const root = runRoot(project, task)
  const meter = history ?? foldedHistory(events)
  const limit = runLimit(root, history === undefined ? addedAfter(events, project, root.key) : addedBudget(history, root.key))
  const opened = runOpenedAt(meter, root.key)
  const at = now ?? events.at(-1)?.at
  const elapsedMs = opened === undefined || at === undefined
    ? 0 : Math.max(0, at.epochMilliseconds - opened.epochMilliseconds)
  const spentTokens = runSpentTokens(meter, root.key)
  return {
    limit: limit ?? noBudget,
    used: { tokens: spentTokens, minutes: BudgetMinutes.make(Math.floor(elapsedMs / 60_000)) },
    spent: limit === undefined ? { _tag: 'Available' } : budgetSpent(limit, spentTokens, elapsedMs),
  }
}

// The per-subscription derivation the page, the gear and `work usage --model` read. The
// window basis is the subscription's own usageWindow; the estimate is a measured share of
// that window, or the subscription's recorded estimate when no report exists.
export type SubscriptionUsage = {
  readonly subscription: Subscription
  readonly models: readonly ModelUsage[]
  readonly tokens: Of<typeof TokenCount>
  readonly estimate: Subscription['estimate']
}

type Observation = {
  readonly session: StaffSession
  readonly staff: Staff
  readonly tokens: Of<typeof TokenCount>
  readonly subscription: Of<typeof SubscriptionKey>
  readonly reportAt: Of<typeof Timestamp> | undefined
}

// The last report a session recorded on its own line. A resume turns the session record Live
// and the record itself carries no usage, so the event history keeps a Paused total visible
// across the resume. A later Reported Paused/Ended event replaces it; a NotReported
// observation does not erase a measured total.
const lastReport = (
  events: readonly StoredEvent[], key: Of<typeof StaffSessionKey>,
): { readonly tokens: Of<typeof TokenCount>; readonly at: number } | undefined => {
  let report: { readonly tokens: Of<typeof TokenCount>; readonly at: number } | undefined
  for (const event of events) {
    if (event.line !== 'Session' || event.key !== key) continue
    // A manual report corrects the same observation without moving the session.
    const tokens = event.move === 'report' && event.input.usage._tag === 'Reported' ? event.input.usage.tokens
      : event.move === 'next' && 'observed' in event.input &&
          (event.input.observed._tag === 'Paused' || event.input.observed._tag === 'Ended') &&
          event.input.observed.usage._tag === 'Reported'
        ? event.input.observed.usage.tokens
        : undefined
    if (tokens !== undefined) report = { tokens, at: event.at.epochMilliseconds }
  }
  return report
}

// A session's own report is the latest Reported Paused/Ended observation, from its current
// record or the journal events that survive a resume. A session with no report is
// NotReported and contributes no kind of usage. `reportAt` caps its running span at the
// instant that report measured, so a resumed Live span is not counted before it reports.
const observations = (project: Project, events: readonly StoredEvent[]): readonly Observation[] =>
  [...project.sessions.values()].flatMap((session) => {
    const current = (session._tag === 'Paused' || session._tag === 'Ended') &&
      session.usage._tag === 'Reported' ? session.usage.tokens : undefined
    const history = lastReport(events, session.key)
    const tokens = history?.tokens ?? current
    const staff = staffOfSession(project, session)
    const subscription = subscriptionOfSession(project, session)
    return tokens === undefined || !staff || !subscription ? []
      : [{ session, staff, tokens, subscription: subscription.key,
        reportAt: history === undefined ? undefined : DateTime.makeUnsafe(history.at) }]
  })

const eventAt = (events: readonly StoredEvent[], number: number): number | undefined =>
  events.find((event) => event.number === number)?.at.epochMilliseconds

// The spans the session was actually running: a Starting-to-Live or Paused-to-Live event
// opens a span, and the pause or end observation closes it. A paused session is not using
// the subscription, so its gap is not measured usage.
const runningIntervals = (
  events: readonly StoredEvent[], session: StaffSession,
): readonly { readonly from: number; readonly to: number }[] => {
  const intervals: Array<{ from: number; to: number }> = []
  let start: number | undefined
  const observed = (event: StoredEvent) => event.line === 'Session' && event.key === session.key
  for (const event of events.filter(observed)) {
    if (event.from === 'Starting' && event.move === 'next') {
      start = event.at.epochMilliseconds
      continue
    }
    if (event.from === 'Live' && event.move === 'next' && event.input.observed._tag === 'Paused') {
      if (start !== undefined) intervals.push({ from: start, to: event.at.epochMilliseconds })
      start = undefined
      continue
    }
    if (event.from === 'Paused' && event.move === 'next' && event.input.observed._tag === 'Live') {
      start = event.at.epochMilliseconds
      continue
    }
    if ((event.from === 'Live' || event.from === 'Paused') && event.move === 'next' &&
        event.input.observed._tag === 'Ended') {
      if (start !== undefined) intervals.push({ from: start, to: event.at.epochMilliseconds })
      start = undefined
    }
  }
  return intervals
}

// The running minute intervals a subscription's reported sessions measured inside its usage
// window, merged so concurrent sessions do not count the same window minute twice.
const windowIntervals = (
  project: Project, subscription: Subscription, events: readonly StoredEvent[],
): readonly { readonly from: number; readonly to: number }[] => {
  const now = eventAt(events, project.read)
  if (now === undefined) return []
  const window = subscription.usageWindow * 60_000
  const intervals: Array<{ from: number; to: number }> = []
  for (const { session, subscription: key, reportAt } of observations(project, events)) {
    if (key !== subscription.key) continue
    for (const run of runningIntervals(events, session)) {
      const from = Math.max(run.from, now - window)
      const measuredTo = reportAt === undefined ? run.to : Math.min(run.to, reportAt.epochMilliseconds)
      const to = Math.min(measuredTo, now)
      // A report is measured usage even when its running span is under the clock's
      // resolution: the share is then 0, not a fallback to the recorded estimate.
      if (to >= from) intervals.push({ from, to })
    }
  }
  intervals.sort((left, right) => left.from - right.from)
  const merged: Array<{ from: number; to: number }> = []
  for (const interval of intervals) {
    const last = merged.at(-1)
    if (last && interval.from <= last.to) last.to = Math.max(last.to, interval.to)
    else merged.push({ ...interval })
  }
  return merged
}

// The sessions whose measured running interval overlaps the current usage window. A report
// outside the window is still a recorded total, but it is not evidence about this window.
const inWindow = (
  project: Project, subscription: Subscription, events: readonly StoredEvent[],
): readonly Observation[] => {
  const now = eventAt(events, project.read)
  if (now === undefined) return []
  const window = subscription.usageWindow * 60_000
  return observations(project, events).filter(({ session, subscription: key, reportAt }) =>
    key === subscription.key && runningIntervals(events, session)
      .some(({ from, to }) => Math.min(reportAt === undefined ? to : Math.min(to, reportAt.epochMilliseconds), now) >=
        Math.max(from, now - window)))
}

const usageOfSubscription = (
  project: Project, subscription: Subscription, events: readonly StoredEvent[],
): SubscriptionUsage => {
  const reported = observations(project, events).filter(({ subscription: key }) => key === subscription.key)
  const models = new Map<Of<typeof ModelName>, number>()
  for (const { staff, tokens } of reported)
    models.set(staff.model, (models.get(staff.model) ?? 0) + tokens)
  const modelRows = [...models.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([model, tokens]): ModelUsage => ({ model, tokens: TokenCount.make(tokens) }))
  const tokens = TokenCount.make(modelRows.reduce((sum, row) => sum + row.tokens, 0))
  // The plan's own estimate is the fallback only when nothing reported for this
  // subscription. A report is measured usage even when its running span falls outside the
  // window: the share is then 0 and the plan's guess must not stand beside real tokens.
  if (reported.length === 0)
    return { subscription, models: modelRows, tokens, estimate: subscription.estimate }
  const intervals = windowIntervals(project, subscription, events)
  const minutes = intervals.reduce((sum, { from, to }) => sum + (to - from), 0) / 60_000
  const window = inWindow(project, subscription, events)
  const reportedTokens = window.reduce((sum, { tokens: total }) => sum + total, 0)
  const shownMinutes = Math.round(minutes * 10) / 10
  const estimate = {
    _tag: 'Estimated' as const,
    share: WindowShare.make(Math.min(1, minutes / subscription.usageWindow)),
    why: Rationale.make(
      `${window.length} ${window.length === 1 ? 'session' : 'sessions'} reported ${reportedTokens} tokens ` +
      `over ${shownMinutes} of its ${subscription.usageWindow}-minute window`,
    ),
  }
  return { subscription, models: modelRows, tokens, estimate }
}

// The one usage derivation: every subscription in the staffing plan with its recorded
// per-model totals and its estimate or NoEstimate. The journal's events supply the
// observation times; the project's session records supply the model and tokens.
export const usageOf = (project: Project, events: readonly StoredEvent[] = []): readonly SubscriptionUsage[] =>
  [...(projectStaffing(project)?.subscriptions.values() ?? [])].map((subscription) =>
    usageOfSubscription(project, subscription, events))

// The estimate the staff screen, the gear and the CLI show for one subscription. A reported
// session is a measured share of the window; the subscription's own recorded estimate is
// the fallback only when nothing is reported, and NoEstimate says No estimate.
export const usageEstimate = (
  project: Project, subscription: Subscription, events: readonly StoredEvent[] = [],
): Subscription['estimate'] =>
  usageOf(project, events).find((row) => row.subscription.key === subscription.key)?.estimate ?? subscription.estimate

// The one wording for an estimate, shared by the staff screen, the gear and the CLI. A
// subscription without a recorded estimate and without reported usage says No estimate: a
// live session or a NotReported observation is not a measured share.
export const estimateWords = (estimate: Subscription['estimate'] | undefined): Of<typeof Markdown> =>
  Markdown.make(estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the usage window · ${estimate.why}`
    : 'No estimate')
