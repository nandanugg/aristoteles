import { html } from 'htm/preact'
import {
  rolesOf, type Project, type Staff, type StaffingPlan as ProjectStaffing, type Subscription,
} from '../../../core/schema/project.ts'
import { staffInstructionLabel, staffInstructionWords } from '../../words/project.ts'
import { roleKindWords } from './model.ts'

const subscriptionWords = (subscription: Subscription) =>
  `${subscription.plan} · ${subscription.account}`

// The staffing arrangement as Nanda's sketch: every project role once on the left, the staff
// card that serves it on the right, the allowed subagents and the subscription's cost. It is a
// read-only view of the plan; changes go through a Staffing proposal.
function StaffingView({ plan, project }: {
  readonly plan: ProjectStaffing
  readonly project: Project
}): ReturnType<typeof html> {
  const roles = rolesOf(project)
  const staff = [...plan.staff.values()]
  const pairs = staff.map((member) => ({
    staff: member,
    roles: roles.filter((role) => member.roles.includes(role.key)),
  }))
  const unassigned = roles.filter((role) => !staff.some((member) => member.roles.includes(role.key)))
  const windowText = (subscription: Subscription) => subscription.usageWindow === 300
    ? '5-hour window' : `${subscription.usageWindow}-minute window`
  const estimateLine = (subscription: Subscription) => subscription.estimate._tag === 'Estimated'
    ? `${(subscription.estimate.share * 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}% of one ${windowText(subscription)} · ${subscription.estimate.why}`
    : 'No estimate'
  const subagentCount = (member: Pick<Staff, 'subagents'>): number =>
    member.subagents._tag === 'Present' ? Number(member.subagents.count) : 0
  return html`<section aria-label="Staffing arrangement">
    <style>${`
      .staffing-card .kv { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr); gap: 2px 10px; align-items: baseline; }
      .staffing-card .kv .k { width: auto; }
      .staffing-card .kv .v { white-space: normal; overflow-wrap: anywhere; font-family: inherit; font-size: 13px; }
    `}</style>
    <section class="staffing-cost" aria-label="Subscriptions">
      <div class="staffing-cost-head"><h3>Cost per one project</h3></div>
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
              <small><strong>${estimateLine(subscription)}</strong></small>
            </div>` : html`<small class="muted">No estimate</small>`}
        </div>`)}
    </section>
    <div class="staffing-graph">
      ${pairs.map(({ staff: member, roles: held }) => {
        const subagents = member.subagents
        const count = subagentCount(member)
        return html`<div class="staffing-pair" key=${member.key}>
        <div class="staffing-roles">
          ${held.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${roleKindWords(project, role)}</span>
          </div>`)}
        </div>
        <article class="staffing-card" data-staff-card=${member.key} aria-label=${`Staff ${member.name}`}>
          <div class="staffing-card-head"><h3>${member.name}</h3></div>
          <div class="kv"><span class="k">Model</span><span class="v">${member.model}</span></div>
          <div class="kv"><span class="k">Launch command</span><span class="v"><code>${member.launch}</code></span></div>
          <div class="kv"><span class="k">${staffInstructionLabel}</span><span class="v">${staffInstructionWords(member)}</span></div>
          ${plan.subscriptions.get(member.subscription) === undefined
            ? html`<p class="muted">The plan has no subscription for this staff.</p>`
            : html`<div class="kv"><span class="k">Subscription</span>
                <span class="v">${subscriptionWords(plan.subscriptions.get(member.subscription)!)}</span></div>`}
          <div class="kv"><span class="k">Allowed subagents</span><span class="v">${count}</span></div>
          ${subagents._tag === 'Present' ? html`
            <div class="kv"><span class="k">Subagent model</span><span class="v">${subagents.model}</span></div>
            <div class="kv"><span class="k">Subagent roles</span><span class="v">${subagents.roles.map((key) =>
              roles.find((role) => role.key === key)?.name ?? key).join(', ') || 'None'}</span></div>` : null}
          ${held.length ? html`<ul class="staffing-card-roles" aria-label="Assigned roles">
            ${held.map((role) => html`<li key=${role.key}>${role.name}</li>`)}</ul>` : null}
        </article>
      </div>`
      })}
      ${unassigned.length ? html`<div class="staffing-pair">
        <div class="staffing-roles">
          ${unassigned.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${roleKindWords(project, role)}</span></div>`)}
        </div>
        <article class="staffing-card" aria-label="Unassigned roles">
          <div class="staffing-card-head"><h3>No staff yet</h3></div>
          <p class="muted">Assign every role to a staff before the host reviews this plan.</p>
        </article>
      </div>` : null}
    </div>
  </section>`
}
export const staffingView = (props: Parameters<typeof StaffingView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffingView} ...${props} key=${key} />`
