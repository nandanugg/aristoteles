// A modal window: a click on the back or Escape closes it.
import type { VNode } from 'preact'
import { html } from 'htm/preact'
import { useLayoutEffect, useRef } from 'preact/hooks'
import { Name, type Of } from '../../../core/schema/project.ts'
import { icons, icon } from './icons.ts'

function Modal({ title, kind, headingAside, onClose, children }: {
  readonly title: Of<typeof Name>
  readonly kind: Of<typeof Name>
  readonly headingAside: VNode | null
  readonly onClose: () => void
  readonly children: VNode | readonly VNode[]
}) {
  const dialog = useRef<HTMLDivElement>(null)
  const close = useRef<HTMLButtonElement>(null)
  // The listener is attached before paint, so an Escape pressed as soon as the dialog appears
  // is never lost to the passive effect's later flush.
  useLayoutEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', on)
    return () => window.removeEventListener('keydown', on)
  }, [onClose])
  useLayoutEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    close.current?.focus()
    const on = (e: KeyboardEvent) => {
      if (e.key !== 'Tab') return
      const root = dialog.current
      if (!root) return
      const focusable = [...root.querySelectorAll<HTMLElement>(
        'a[href], button, input, select, textarea, [tabindex]')]
        .filter((el) => !el.matches(':disabled') && el.tabIndex >= 0 &&
          el.getAttribute('aria-hidden') !== 'true' && !el.closest('[hidden], [inert]') &&
          el.getClientRects().length > 0)
      const first = focusable[0]
      const last = focusable.at(-1)
      if (!first || !last) {
        e.preventDefault()
        return
      }
      const at = focusable.findIndex((el) => el === document.activeElement)
      if (e.shiftKey ? at <= 0 : at === -1 || at === focusable.length - 1) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
      }
    }
    window.addEventListener('keydown', on)
    return () => {
      window.removeEventListener('keydown', on)
      if (opener?.isConnected) opener.focus()
    }
  }, [])
  const back = (e: Event) => e.target === e.currentTarget && onClose()
  return html`<div class="modal-back" onClick=${back}>
    <div class=${`modal ${kind}`} role="dialog" aria-modal="true" aria-label=${title} ref=${dialog}>
      <div class="modal-top">${headingAside
        ? html`<div class="modal-heading"><h2>${title}</h2>${headingAside}</div>`
        : html`<h2>${title}</h2>`}
        <button class="icon-button" aria-label="Close" ref=${close}
          onClick=${onClose}>${icon(icons.close)}</button></div>
      ${children}
    </div>
  </div>`
}
export const modal = (props: Parameters<typeof Modal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Modal} ...${props} key=${key} />`
