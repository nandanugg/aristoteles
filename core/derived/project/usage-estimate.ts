import type { Subscription } from '../../../src/domain/project/staff.ts'

// Usage is estimated only when the subscription has a recorded estimate with its rationale.
// Session lifecycle events have no metered usage or duration, so they cannot supply a new value.
export const usageEstimate = (subscription: Subscription): Subscription['estimate'] =>
  subscription.estimate

export const usageEstimateWords = (subscription: Subscription): string => {
  const estimate = usageEstimate(subscription)
  return estimate._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the usage window · ${estimate.why}`
    : 'No estimate'
}
