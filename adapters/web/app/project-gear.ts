import { html } from 'htm/preact'
import { Name } from '../../../core/schema/project.ts'
import { Modal } from './modal.ts'
import type { ScreenProps } from './project-shell.ts'
import { subscriptionsOf } from './model.ts'

// The gear: the project's own settings in one place. The old page's settings file is gone;
// theme and sound are page preferences (W10) and the project facts come from the projection.
export function Gear({ project, onClose }: {
  readonly project: ScreenProps['project']
  readonly onClose: () => void
}) {
  return html`<${Modal} title=${Name.make('Settings')} kind="wide" onClose=${onClose}>
    <div class="gear-body">
      <section aria-label="Project">
        <h3 class="section-title">Project</h3>
        <p>Owner · ${project.owner.name}</p>
        <p>Phase · ${project.phase._tag}</p>
        <p>Read position · ${project.read}</p>
      </section>
      <section aria-label="Roles">
        <h3 class="section-title">Roles</h3>
        <ul>${[...project.roles.values()].map((role) => html`<li key=${role.key}>
          <strong>${role.name}</strong> · ${role._tag} · responsibility v${role.responsibility.number}</li>`)}</ul>
      </section>
      <section aria-label="Subscriptions">
        <h3 class="section-title">Subscriptions</h3>
        <ul>${subscriptionsOf(project).map((subscription) => html`<li key=${subscription.key}>
          ${subscription.provider} ${subscription.plan} · ${subscription.account}</li>`)}</ul>
      </section>
      <p class="muted">The light or dark theme and the sound are set at the sidebar's foot.</p>
    </div>
  <//>`
}
