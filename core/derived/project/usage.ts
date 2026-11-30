import type { Project, Subscription } from '../../schema/project.ts'
import { Markdown, type Of } from '../../schema/project.ts'

// The staffing view's estimate: the subscription's own measured share, or the words
// "No estimate". W12 folds real session data in here; never a number invented by the page.
export const usageEstimate = (_project: Project, subscription: Subscription): Subscription['estimate'] =>
  subscription.estimate

export const estimateWords = (estimate: Subscription['estimate'] | undefined): Of<typeof Markdown> =>
  Markdown.make(estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the window · ${estimate.why}`
    : 'No estimate')
