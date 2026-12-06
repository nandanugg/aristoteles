import { html } from 'htm/preact'
import { currentQuoteAt, type CurrentFile } from '../../../core/state/parent-review.ts'
import type { Quote, Evidence, Of } from '../../../core/schema/project.ts'

function ReviewEvidence({ evidence, current }: {
  readonly evidence: Of<typeof Quote> | Of<typeof Evidence>
  readonly current?: CurrentFile
}) {
  const shown = current && evidence._tag === 'Quote' ? currentQuoteAt(current, evidence) : undefined
  return evidence._tag === 'Quote'
    ? html`<blockquote>${evidence.text}<footer>${evidence.file} · ${evidence.lines.first}–${evidence.lines.last}${'target' in evidence && evidence.target._tag === 'Target' ? ` · target ${evidence.target.name}` : ''}${'source' in evidence && evidence.source._tag === 'Part' ? ` · ${evidence.source.task}, Done at ${evidence.source.doneIn}` : ''}</footer></blockquote>
      ${shown ? html`<p>Current: ${shown.text}${shown.owners.length
        ? ' · ' + shown.owners.map(({ task, doneIn }) => `${task} at ${doneIn}`).join(', ') : ''}</p>` : null}`
    : html`<p>${evidence.command.text} · exit ${evidence.exit}${'target' in evidence && evidence.target._tag === 'Target' ? ` · target ${evidence.target.name}` : ''}${evidence.source._tag === 'Part'
        ? ` · ${evidence.source.task}, Done at ${evidence.source.doneIn}` : ''}</p>
      <pre>${evidence.stdout}</pre>${evidence.stderr ? html`<pre>${evidence.stderr}</pre>` : null}`
}
export const reviewEvidence = (props: Parameters<typeof ReviewEvidence>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ReviewEvidence} ...${props} key=${key} />`
