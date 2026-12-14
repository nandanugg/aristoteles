import { html } from 'htm/preact'
import { currentQuoteAt, type CurrentFile } from '../../../core/state/parent-review.ts'
import type { Quote, Evidence, Of } from '../../../core/schema/project.ts'

function ReviewEvidence({ evidence, current }: {
  readonly evidence: Of<typeof Quote> | Of<typeof Evidence>
  readonly current?: CurrentFile
}) {
  if (!('observed' in evidence)) {
    const shown = current ? currentQuoteAt(current, evidence) : undefined
    return html`<blockquote>${evidence.text}<footer>${evidence.file} · ${evidence.lines.first}–${evidence.lines.last}</footer></blockquote>
      ${shown ? html`<p>Current: ${shown.text}${shown.owners.length
        ? ' · ' + shown.owners.map(({ task, doneIn }) => `${task} at ${doneIn}`).join(', ') : ''}</p>` : null}`
  }
  const { observed, source } = evidence
  const sourceWords = source._tag === 'Artifact' ? ` · artifact ${source.name}`
    : source._tag === 'Part' ? ` · ${source.task}, Done at ${source.doneIn}` : ''
  if (observed._tag === 'Quote') {
    const shown = current ? currentQuoteAt(current, observed) : undefined
    return html`<blockquote>${observed.text}<footer>${observed.file} · ${observed.lines.first}–${observed.lines.last}${sourceWords}</footer></blockquote>
      ${shown ? html`<p>Current: ${shown.text}${shown.owners.length
        ? ' · ' + shown.owners.map(({ task, doneIn }) => `${task} at ${doneIn}`).join(', ') : ''}</p>` : null}`
  }
  return html`<p>${observed.command.text} · exit ${observed.exit}${sourceWords}</p>
    <pre>${observed.stdout}</pre>${observed.stderr ? html`<pre>${observed.stderr}</pre>` : null}`
}
export const reviewEvidence = (props: Parameters<typeof ReviewEvidence>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ReviewEvidence} ...${props} key=${key} />`
