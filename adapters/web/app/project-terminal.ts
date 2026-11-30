import { html } from 'htm/preact'
import { Name } from '../../../core/schema/project.ts'
import { Modal } from './modal.ts'
import { hasPane } from './model.ts'
import type { ScreenProps } from './project-shell.ts'

// The terminal of a staff session is transport, never journaled: W4 replaces this shell with
// the live pane. The list names the sessions that have a pane.
export function TerminalView({ project, openTerminal }: ScreenProps) {
  const sessions = [...project.sessions.values()]
  return html`<section class="review-stage" aria-label="Terminals">
    ${sessions.length ? html`<div class="review-grid">${sessions.map((session) => {
      const staff = session.staff
      const pane = hasPane(session) ? session.pane.address : undefined
      return html`<button class="review-card" key=${session.key} data-state=${session._tag}
        disabled=${pane === undefined} onClick=${() => pane !== undefined && openTerminal(session.key)}>
        <span class="review-card-top"><span class="chip review-state">${session._tag}</span></span>
        <strong>${staff.name}</strong>
        <span class="review-description">${staff.model}${pane === undefined ? '' : ' · ' + pane}</span>
      </button>`
    })}</div>` : html`<p class="muted">No staff session yet.</p>`}
  </section>`
}

export function TerminalDialog({ project, sessionKey, onClose }: {
  readonly project: ScreenProps['project']
  readonly sessionKey: Parameters<ScreenProps['openTerminal']>[0]
  readonly onClose: () => void
}) {
  const session = project.sessions.get(sessionKey)
  return html`<${Modal} title=${Name.make('Terminal · ' + (session?.staff.name ?? sessionKey))} kind=${Name.make('term')} headingAside=${null} onClose=${onClose}>
    <div class="term"><p>Reading the pane…</p></div>
  <//>`
}
