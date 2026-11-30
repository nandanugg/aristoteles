import { Rationale, WindowShare, type Project, type Subscription } from '../../schema/project.ts'

// The sessions this subscription's staff started and the journal still holds in use. An
// ended session no longer occupies a provider slot, so it is no evidence of current use.
const sessionsInUse = (project: Project, subscription: Subscription) =>
  [...project.sessions.values()].filter((session) =>
    session._tag !== 'Ended' && session.staff.subscription.key === subscription.key,
  )

// The one usage estimate: the subscription's own recorded estimate when it has one, else the
// share of the usage window's session allowance its sessions occupy, else No estimate. The
// session records are the only real usage the journal holds; no token count is invented.
export const usageEstimate = (project: Project, subscription: Subscription): Subscription['estimate'] => {
  if (subscription.estimate._tag === 'Estimated') return subscription.estimate
  const limit = subscription.sessions
  if (limit._tag === 'Unlimited') return subscription.estimate
  const sessions = sessionsInUse(project, subscription)
  if (sessions.length === 0) return subscription.estimate
  return {
    _tag: 'Estimated',
    share: WindowShare.make(sessions.length / limit.max),
    why: Rationale.make(
      `${sessions.length} of ${limit.max} sessions in use in its ${subscription.usageWindow}-minute window, ` +
      'measured from the journal’s session records',
    ),
  }
}

export const estimateWords = (estimate: Subscription['estimate'] | undefined): string =>
  estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the usage window · ${estimate.why}`
    : 'No estimate'

// The same words the staffing view shows, for `work usage --model` to print once the CLI
// reads the estimate instead of recording tokens by hand.
export const usageWords = (project: Project, subscription: Subscription): string =>
  estimateWords(usageEstimate(project, subscription))
