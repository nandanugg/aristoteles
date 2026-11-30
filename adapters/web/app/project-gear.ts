import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { projectStaff } from '../../../core/schema/project.ts'
import { Modal } from './modal.ts'
import type { ScreenProps } from './project-shell.ts'
import { subscriptionsOf } from './model.ts'

type Tab = 'settings' | 'directions' | 'agents'

// Theme and sound are page preferences in the shell. Project facts below come from the shared
// projection; there is no settings record or settings line in the project schema.
export function Gear({ project, onClose }: {
  readonly project: ScreenProps['project']
  readonly onClose: () => void
}) {
  const [tab, setTab] = useState<Tab>('settings')
  const directions = [...project.proposals.values()].flatMap(({ value, phase, key }) =>
    value._tag === 'Direction' && phase._tag === 'Accepted' && phase.version.value._tag === 'Direction'
      ? [{ key, direction: phase.version.value, number: phase.version.number }] : [])
  return html`<${Modal} title="Settings" kind="wide" onClose=${onClose}>
    <div class="gear-body">
      <div class="tabs" role="tablist" aria-label="Settings sections">
        ${(['settings', 'directions', 'agents'] as const).map((name) => html`<button class="tab"
          role="tab" aria-selected=${tab === name} onClick=${() => setTab(name)}>${name === 'agents' ? 'Agents' : name[0]?.toUpperCase() + name.slice(1)}</button>`)}
      </div>
      ${tab === 'settings' ? html`<section aria-label="Project settings">
        <h3 class="section-title">Project</h3>
        <p>Owner · ${project.owner.name}</p><p>Phase · ${project.phase._tag}</p>
        <p>Read position · ${project.read}</p>
        <h3 class="section-title">Subscriptions</h3>
        <ul>${subscriptionsOf(project).map((subscription) => html`<li key=${subscription.key}>
          ${subscription.provider} ${subscription.plan} · ${subscription.account}</li>`)}</ul>
        <p class="muted">Theme and sound are page preferences in the sidebar.</p>
      </section>` : tab === 'directions' ? html`<section aria-label="Current directions">
        <h3 class="section-title">Directions</h3>
        ${directions.length ? html`<div class="md">${directions.map(({ key, direction, number }) => html`<article key=${key}>
          <h3>${direction.name} <span class="muted">v${number}</span></h3>
          <p>${direction.summary}</p>
        </article>`)}</div>` : html`<p class="muted">No direction is approved yet.</p>`}
      </section>` : html`<section aria-label="Agents and roles">
        <h3 class="section-title">Roles</h3>
        <ul>${[...project.roles.values()].map((role) => html`<li key=${role.key}>
          <strong>${role.name}</strong> · ${role._tag} · responsibility v${role.responsibility.number}
          <p>${role.responsibility.value.summary}</p></li>`)}</ul>
        <h3 class="section-title">Agents</h3>
        <ul>${projectStaff(project).map((staff) => html`<li key=${staff.key}>
          <strong>${staff.name}</strong> · ${staff.model} · ${staff.roles.map((key) => project.roles.get(key)?.name ?? '').filter(Boolean).join(', ')}</li>`)}</ul>
      </section>`}
    </div>
  <//>`
}
