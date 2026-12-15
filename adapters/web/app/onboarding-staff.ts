// Staff step: how to add staff, then every drafted staff member as a view-only card with its
// stored checks unioned with Session check events. Every change goes through the host.
import { html } from 'htm/preact'
import { staffCheckFacts, staffCheckOpen } from '../../../core/derived/project/staff-rows.ts'
import {
  hostRole, staffOf, type Of, type Project, type Staff, type StaffCheck, type StoredEvent,
} from '../../../core/schema/project.ts'

const initials = (member: Staff): string => {
  const word = member.model.split(/[\s-]/).find((part) => part.length > 0) ?? member.name
  return word.slice(0, 2).toUpperCase()
}

// A valid staff always records at least one check; a malformed runtime input with none gets no
// pill at all rather than a zero-count state.
const nonEmptyChecks = (
  checks: readonly Of<typeof StaffCheck>[],
): readonly [Of<typeof StaffCheck>, ...Of<typeof StaffCheck>[]] | undefined => {
  const [first, ...rest] = checks
  return first === undefined ? undefined : [first, ...rest]
}

const checkPill = (
  checks: readonly [Of<typeof StaffCheck>, ...Of<typeof StaffCheck>[]],
  open: readonly Of<typeof StaffCheck>[],
): ReturnType<typeof html> => {
  const ready = open.length === 0
  const title = ready
    ? 'All five checks recorded'
    : `Open checks: ${open.map(({ _tag }) => _tag).join(', ')}`
  return html`<span class=${`state ${ready ? 'ready' : 'part'}`} title=${title}><i aria-hidden="true"></i>${ready ? 'Ready' : `${checks.length} of 5 checks`}</span>`
}

export const onboardingStaff = (props: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly staff: readonly Staff[]
}): ReturnType<typeof html> => {
  const hostKey = hostRole(props.project).key
  const hostStaff = staffOf(props.project, hostKey)
  const isHost = (member: Staff): boolean =>
    member.key === hostStaff?.key || member.roles.includes(hostKey)
  const ordered = [
    ...props.staff.filter(isHost),
    ...props.staff.filter((member) => !isHost(member)),
  ]
  return html`<section class="staff-step">
    <div class="howadd"><b>The host is your first staff member.</b> To add another, tell the host how to start it and any custom instruction, for example:<q>Add codex with gpt-5, started with <code>codex --model gpt-5 {prompt}</code>. Custom instruction: keep each answer under 200 lines.</q> The host starts it once and checks it before it appears here. Roles are given to staff in the workflow step. To change anything, tell the host.</div>
    <div class="grid sgrid" aria-label="Staff">
      ${ordered.map((member) => {
        const host = isHost(member)
        const facts = staffCheckFacts(props.project, props.events, member)
        const checks = nonEmptyChecks(facts.length > 0 ? facts : member.checks)
        const open = staffCheckOpen(props.project, props.events, member)
        return html`<article class="card scard" key=${member.key}>
          <div class="shd">
            <span class="av2" aria-hidden="true">${initials(member)}</span>
            <div class="nm">
              <h3>${member.name}</h3>
              ${host ? html`<span class="badge">Host</span>` : null}
              <small class="model">${member.model}</small>
            </div>
            ${checks === undefined ? null : checkPill(checks, open)}
          </div>
          <p class="why">${member.why}</p>
          <div class="sf">
            <span class="lbl">Starts with</span>
            ${host ? html`<span>${member.launch}</span>` : html`<code class="launch">${member.launch}</code>`}
          </div>
          <div class="sf">
            <span class="lbl">Custom instruction</span>
            ${member.brief._tag === 'Present'
              ? html`<span>${member.brief.text}</span>`
              : html`<span class="none">None</span>`}
          </div>
        </article>`
      })}
    </div>
  </section>`
}
