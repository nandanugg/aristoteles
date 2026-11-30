import { html } from 'htm/preact'
import { rolesOf, type Project, type StaffingPlan as ProjectStaffing, type Subscription } from '../../../core/schema/project.ts'
import { estimateWords } from '../../../core/derived/project/usage.ts'
const subscriptionWords = (subscription: Subscription) =>
  `${subscription.provider} ${subscription.plan} · ${subscription.account}`
const windowWords = (subscription: Subscription) =>
  `${subscription.usageWindow} min window · ${subscription.sessions._tag === 'Limited'
    ? `${subscription.sessions.max} sessions` : 'Unlimited sessions'}`

// The staffing arrangement as Nanda's sketch: every project role once on the left, the staff
// card that serves it on the right, the allowed subagents and the subscription's estimate.
// The plan is the domain's plan (an accepted version or the opening), never a page copy.
export function StaffingView({ plan, project }: {
  readonly plan: ProjectStaffing
  readonly project: Project
}): ReturnType<typeof html> {
  const staff = [...plan.staff.values()]
  const pairs = staff.map((member) => ({
    staff: member,
    roles: rolesOf(project).filter((role) => member.roles.includes(role.key)),
  }))
  const unassigned = rolesOf(project).filter((role) => !staff.some((member) => member.roles.includes(role.key)))
  return html`<section aria-label="Staffing arrangement">
    <section class="staffing-cost" aria-label="Subscriptions">
      <div class="staffing-cost-head"><h3>Subscriptions</h3>
        <span class="muted">${plan.subscriptions.size} in this plan</span></div>
      ${[...plan.subscriptions.values()].map((subscription) => html`
        <div class="staffing-cost-row" key=${subscription.key}>
          <strong>${subscriptionWords(subscription)}</strong>
          ${subscription.estimate._tag === 'Estimated' ? html`
            <div class="staffing-cost-share">
              <div class="staffing-meter" role="meter" aria-label=${subscriptionWords(subscription)}
                aria-valuemin="0" aria-valuemax="100"
                aria-valuenow=${Math.min(100, Math.round(subscription.estimate.share * 1000) / 10)}>
                <span style=${{ width: `${Math.min(100, subscription.estimate.share * 100)}%` }}></span>
              </div>
              <small>${estimateWords(subscription.estimate)}</small>
            </div>` : html`<small class="muted">No estimate</small>`}
          <small class="muted">${windowWords(subscription)}</small>
        </div>`)}
    </section>
    <div class="staffing-graph">
      ${pairs.map(({ staff: member, roles }) => html`<div class="staffing-pair" key=${member.key}>
        <div class="staffing-roles">
          ${roles.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          </div>`)}
        </div>
        <article class="staffing-card" data-staff-card=${member.key} aria-label=${`Staff ${member.name}`}>
          <div class="staffing-card-head"><h3>${member.name}</h3><span class="muted">${member.key}</span></div>
          <div class="kv"><span class="k">Model</span><span class="v">${member.model}</span></div>
          <div class="kv"><span class="k">Launch</span><span class="v"><code>${member.launch}</code></span></div>
          <div class="kv"><span class="k">Allowed subagents</span><span class="v">${member.subagents}</span></div>
          ${plan.subscriptions.get(member.subscription.key) === undefined
            ? html`<p class="muted">The plan has no subscription for this staff.</p>`
            : html`<div class="kv"><span class="k">Subscription</span>
                <span class="v">${subscriptionWords(plan.subscriptions.get(member.subscription.key)!)}</span></div>
              <div class="kv"><span class="k">Estimate</span>
                <span class="v">${estimateWords(plan.subscriptions.get(member.subscription.key)!.estimate)}</span></div>`}
          <ul class="staffing-card-roles" aria-label="Assigned roles">
            ${roles.map((role) => html`<li key=${role.key}>${role.name}</li>`)}
          </ul>
        </article>
      </div>`)}
      ${unassigned.length ? html`<div class="staffing-pair">
        <div class="staffing-roles">
          ${unassigned.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          </div>`)}
        </div>
        <article class="staffing-card" aria-label="Unassigned roles">
          <div class="staffing-card-head"><h3>No staff yet</h3></div>
          <p class="muted">Assign every role to a staff before the host reviews this plan.</p>
        </article>
      </div>` : null}
    </div>
  </section>`
}
