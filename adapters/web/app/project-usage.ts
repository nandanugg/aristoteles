import { html } from 'htm/preact'
import type { Subscription } from '../../../core/schema/project.ts'

// Scalar wording belongs to the page; the shared derivation returns only the checked sum.
export const usageEstimateWords = (estimate: Subscription['estimate'] | undefined): string =>
  estimate?._tag === 'Estimated'
    ? `${Math.round(estimate.share * 1000) / 10}% of the usage window · ${estimate.why}`
    : 'No estimate'

export function UsageEstimate({ estimate }: { readonly estimate: Subscription['estimate'] }) {
  return html`<span class="project-usage">
    <style>${`.project-usage{display:inline-flex;flex-wrap:wrap;gap:.25rem .45rem;align-items:baseline;color:var(--muted,#78818f);font-size:.82rem}.project-usage-label{color:var(--ink,#20242b);font-weight:600}`}</style>
    <span class="project-usage-label">Usage estimate</span>
    <span>${usageEstimateWords(estimate)}</span>
  </span>`
}
