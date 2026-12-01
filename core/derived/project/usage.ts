import type { Subscription } from '../../schema/project.ts'
import { Markdown, type Of } from '../../schema/project.ts'

// The usage estimate is the subscription's own recorded estimate: an Estimated share with
// the rationale naming its evidence, or NoEstimate. The fold exposes no session event times
// or tokens, so a measured share of the usage window cannot be derived here.
export const usageEstimate = (subscription: Subscription): Subscription['estimate'] =>
  subscription.estimate

// The one wording for an estimate, shared by the staff screen, the gear and the CLI. A
// subscription without a recorded estimate says No estimate even while a session is live:
// a session in use is not a measured share.
export const estimateWords = (estimate: Subscription['estimate'] | undefined): Of<typeof Markdown> =>
  Markdown.make(estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the usage window · ${estimate.why}`
    : 'No estimate')
