// Roles step: the host's drafted roles as view-only cards with their icon, name and
// owner-facing summary. Staff wording stays with the host; the owner never sees a brief.
import { html } from 'htm/preact'
import type { Role, Summary } from '../../../core/schema/project.ts'
import { roleIcon } from './role-icon.ts'

export const onboardingRoles = (props: {
  readonly roles: readonly {
    readonly role: Role
    readonly summary: Summary
    readonly fixed: boolean
  }[]
}): ReturnType<typeof html> => html`<section class="roles-step" aria-label="Roles">
  ${props.roles.length === 0
    ? html`<p class="muted" role="status">The host is drafting the roles.</p>`
    : html`<div class="grid">
      ${props.roles.map(({ role, summary, fixed }) => html`<div class="card" key=${role.key} style="cursor:default">
        <div class="top">
          ${roleIcon({ icon: role.icon, name: role.name })}
          <h3>${role.name}</h3>
          ${fixed ? html`<span class="badge from">Always present</span>` : null}
        </div>
        <p class="lead">${summary.lead}</p>
        <ul class="pts">${summary.points.map((point, index) => html`<li key=${index}>${point}</li>`)}</ul>
      </div>`)}
    </div>`}
</section>`
