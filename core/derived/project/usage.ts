import type { Subscription } from '../../schema/project.ts'

// The journal has no metered usage or elapsed session time. Use only the estimate recorded
// on the subscription; otherwise the domain value remains NoEstimate.
export const usageEstimate = (subscription: Subscription): Subscription['estimate'] =>
  subscription.estimate
