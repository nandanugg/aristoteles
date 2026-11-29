import { html } from 'htm/preact'
import { currentQuoteAt, type CurrentFile } from '../../../core/state/parent-review.ts'
import type { TaskEvidence, Of } from '../../../core/schema/project.ts'

export function ReviewEvidence({ evidence, current }: {
  readonly evidence: Of<typeof TaskEvidence>
  readonly current?: CurrentFile
}) {
  const shown = current && evidence._tag === 'Quote' ? currentQuoteAt(current, evidence) : undefined
  return evidence._tag === 'Quote'
    ? html`<blockquote>${evidence.text}<footer>${evidence.file} · ${evidence.lines.first}–${evidence.lines.last}${'source' in evidence ? ` · ${evidence.source.task}, Done at ${evidence.source.doneIn}` : ''}</footer></blockquote>
      ${shown ? html`<p>Current: ${shown.text}${shown.owners.length
        ? ' · ' + shown.owners.map(({ task, doneIn }) => `${task} at ${doneIn}`).join(', ') : ''}</p>` : null}`
    : html`<p>${evidence.command.text} · exit ${evidence.exit}</p>
      <pre>${evidence.stdout}</pre>${evidence.stderr ? html`<pre>${evidence.stderr}</pre>` : null}`
}
