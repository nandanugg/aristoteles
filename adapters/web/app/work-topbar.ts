// The lean top bar shared by onboarding, work and the projects page (P16/P19): the panel
// button for the left sidebar, the folder crumb that opens the projects page, the folder /
// project (or folder / Onboarding) title, and after onboarding the ticket filter chips.
// Onboarding has no ticket chips; the projects page marks the folder crumb current and shows
// no project title or chips. Clicking a ticket chip selects it; clicking the selected chip
// again, or All tickets, clears the filter. All owner-facing wording comes from the words
// adapter.
import { html } from 'htm/preact'
import type { Name, Of, TaskKey } from '../../../core/schema/project.ts'
import {
  workTopbarAllTickets, workTopbarFolderLabel, workTopbarOnboardingTitle,
  workTopbarSeparator, workTopbarSidebarLabel, workTopbarTicketGroupLabel,
} from '../../words/project.ts'
import { icon, icons } from './icons.ts'
import { ticketColour } from './ticket-colour.ts'

export interface WorkTopbarTicket {
  readonly key: Of<typeof TaskKey>
  readonly name: Of<typeof Name>
}

export type WorkTopbarScreen = 'onboarding' | 'work' | 'projects'

export interface WorkTopbarProps {
  readonly folder: string
  readonly project: string
  readonly screen: WorkTopbarScreen
  readonly sidebarOpen: boolean
  readonly onToggleSidebar: () => void
  readonly onShowProjects: () => void
  readonly tickets: readonly WorkTopbarTicket[]
  readonly selectedTicket: Of<typeof TaskKey> | null
  readonly onSelectTicket: (key: Of<typeof TaskKey> | null) => void
}

function WorkTopbar({
  folder, project, screen, sidebarOpen, onToggleSidebar, onShowProjects,
  tickets, selectedTicket, onSelectTicket,
}: WorkTopbarProps) {
  const projects = screen === 'projects'
  return html`<header class="lean wp-topbar">
    <div class="hd">
      <button class="panel-btn" type="button"
        aria-label=${workTopbarSidebarLabel(sidebarOpen)}
        aria-expanded=${sidebarOpen}
        aria-controls="prefs"
        onClick=${onToggleSidebar}>${icon(icons.panel, 18)}</button>
      <button class="crumb" type="button"
        aria-label=${workTopbarFolderLabel(folder)}
        aria-current=${projects ? 'page' : undefined}
        onClick=${onShowProjects}>${icon(icons.folder, 18)}<span>${folder}</span></button>
      ${projects ? null : html`<span class="sep" aria-hidden="true">${workTopbarSeparator}</span>
        <h1>${screen === 'onboarding' ? workTopbarOnboardingTitle : project}</h1>`}
      ${screen === 'work'
        ? html`<div id="tbar">
            <div class="tickets" role="group" aria-label=${workTopbarTicketGroupLabel}>
              <button type="button" aria-pressed=${selectedTicket === null}
                onClick=${() => onSelectTicket(null)}>${workTopbarAllTickets}</button>
              ${tickets.map((ticket) => html`<button key=${ticket.key} type="button"
                style=${{ '--tk': ticketColour(ticket.key) }}
                aria-pressed=${selectedTicket === ticket.key}
                onClick=${() => onSelectTicket(selectedTicket === ticket.key ? null : ticket.key)}>
                <i aria-hidden="true"></i>${ticket.name}</button>`)}
            </div>
          </div>`
        : null}
    </div>
  </header>`
}

export const workTopbar = (props: WorkTopbarProps, key?: string | number): ReturnType<typeof html> =>
  html`<${WorkTopbar} ...${props} key=${key} />`
