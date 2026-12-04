import { html } from 'htm/preact'
import { useState } from 'preact/hooks'

export interface ReviewInputProps {
  readonly label: string
  readonly action: string
  readonly compact?: boolean
  readonly onSubmit: (words: string) => Promise<void>
  readonly key?: string | number
}
function ReviewInput({ label, action, onSubmit, compact = false }: ReviewInputProps) {
  const [words, setWords] = useState('')
  const [saving, setSaving] = useState(false)
  return html`<form class=${compact ? 'review-input review-input-compact' : 'review-input'} onSubmit=${async (event: Event) => {
    event.preventDefault()
    if (!words.trim() || saving) return
    setSaving(true)
    try { await onSubmit(words.trim()) } finally { setSaving(false) }
  }}>
    <label class="field">${compact ? '' : html`<span>${label}</span>`}
      <textarea rows="2" aria-label=${compact ? label : undefined} placeholder=${compact ? label : undefined} value=${words}
        onInput=${(e: Event) => setWords((e.currentTarget as HTMLTextAreaElement).value)} /></label>
    <button class="btn primary" disabled=${saving || !words.trim()}>${action}</button>
  </form>`
}
export const reviewInput = (props: ReviewInputProps): ReturnType<typeof html> =>
  html`<${ReviewInput} ...${props} />`
