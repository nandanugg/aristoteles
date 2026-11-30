import { html } from 'htm/preact'
import { estimateWords } from '../../../core/derived/project/usage.ts'
import { roleOf, type Project, type StaffingPlan as ProjectStaffing } from '../../../core/schema/project.ts'

function renderStaffing({ plan, project }: { readonly plan: ProjectStaffing; readonly project: Project }): ReturnType<typeof html> {
  return html`<section aria-label="Staffing arrangement">
    <ul>${[...plan.staff.values()].map((staff) => html`<li key=${staff.key}>
      <strong>${staff.name}</strong> · ${staff.model} · ${staff.subagents} subagents
      <ul>${staff.roles.map((role) => html`<li key=${role}>${roleOf(project, role)?.name ?? role}</li>`)}</ul>
    </li>`)}</ul>
    <h4>Subscriptions</h4>
    <ul>${[...plan.subscriptions.values()].map((sub) => html`<li key=${sub.key}>
      ${sub.provider} · ${sub.account} · ${sub.plan}
      <p>${estimateWords(sub.estimate)}</p>
    </li>`)}</ul>
  </section>`
}

export { renderStaffing as StaffingView }
