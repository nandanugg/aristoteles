import { html } from 'htm/preact'
import type { Subscription } from '../../../core/schema/project.ts'
import { usageEstimateWords } from '../../../core/derived/project/usage-estimate.ts'

// W1 can place this component directly in each subscription/staffing card.
// The rendered value is the checked estimate on that subscription, or No estimate.
export function UsageEstimate({ subscription }: { readonly subscription: Subscription }) {
  return html`<span class="project-usage">
    <style>${`.project-usage{display:inline-flex;flex-wrap:wrap;gap:.25rem .45rem;align-items:baseline;color:var(--muted,#78818f);font-size:.82rem}.project-usage-label{color:var(--ink,#20242b);font-weight:600}`}</style>
    <span class="project-usage-label">Usage estimate</span>
    <span>${usageEstimateWords(subscription)}</span>
  </span>`
}
