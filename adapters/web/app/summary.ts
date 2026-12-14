// The owner-facing summary: its lead sentence, then its supporting points in Pyramid order.
import { html } from 'htm/preact'
import type { Summary } from '../../../core/schema/project.ts'

function SummaryView({ summary }: {
  readonly summary: Summary
}): ReturnType<typeof html> {
  return html`<span class="summary">
    <span class="summary-lead">${summary.lead}</span>
    ${summary.points.map((point, index) => html`<span class="summary-point" key=${index}>${point}</span>`)}
  </span>`
}
export const summaryView = (props: Parameters<typeof SummaryView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${SummaryView} ...${props} key=${key} />`
