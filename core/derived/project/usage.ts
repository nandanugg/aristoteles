import type { Project, Subscription } from '../../schema/project.ts'
import { Markdown, type Of } from '../../schema/project.ts'

// The usage estimate is the subscription's own recorded estimate: an Estimated share with
// the rationale naming its evidence, or NoEstimate. The fold exposes no session event times,
// so a measured share of the usage window cannot be derived here.
export const usageEstimate = (_project: Project, subscription: Subscription): Subscription['estimate'] =>
  subscription.estimate

export const estimateWords = (estimate: Subscription['estimate'] | undefined): Of<typeof Markdown> =>
  Markdown.make(estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the window · ${estimate.why}`
    : 'No estimate')
