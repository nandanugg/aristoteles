// A modal window: a click on the back or Escape closes it.
import type { VNode } from 'preact'
import { html } from 'htm/preact'
import { useLayoutEffect } from 'preact/hooks'
import { Name, type Of } from '../../../core/schema/project.ts'
import { icons, icon } from './icons.ts'

export interface ModalProps {
  readonly title: Of<typeof Name>
  readonly kind: Of<typeof Name>
  readonly headingAside: VNode | null
  readonly onClose: () => void
  readonly children: VNode | readonly VNode[]
  readonly key?: string | number
}
function Modal({ title, kind, headingAside, onClose, children }: ModalProps) {
  // The listener is attached before paint, so an Escape pressed as soon as the dialog appears
  // is never lost to the passive effect's later flush.
  useLayoutEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [onClose])
  const back = (e: Event) => e.target === e.currentTarget && onClose()
  return html`<div class="modal-back" onClick=${back}>
    <div class=${`modal ${kind}`} role="dialog" aria-modal="true" aria-label=${title}>
      <div class="modal-top">${headingAside
        ? html`<div class="modal-heading"><h2>${title}</h2>${headingAside}</div>`
        : html`<h2>${title}</h2>`}
        <button class="icon-button" aria-label="Close"
          onClick=${onClose}>${icon(icons.close)}</button></div>
      ${children}
    </div>
  </div>`
}
export const modal = (props: ModalProps): ReturnType<typeof html> =>
  html`<${Modal} ...${props} />`
