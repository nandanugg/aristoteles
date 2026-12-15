// Staff step: how to add staff, then every drafted staff member as a view-only card with the
// shared check pill drawn from stored checks unioned with Session check events. Every change
// goes through the host.
import { html } from 'htm/preact'
import {
  hostRole, staffOf, type Project, type Staff, type StoredEvent,
} from '../../../core/schema/project.ts'
import { staffCheckStatusWords, staffInstructionLabel, staffInstructionWords, tellHostWords } from '../../words/project.ts'


// A staff member's check status as a pill: green Ready only when every StaffCheck member
// is recorded, yellow with the recorded count otherwise. The facts are the stored
// trial/opening checks unioned with the staff's Session check events. No check fact renders
// no pill at all; the open checks are named on hover. There is no red state.
function StaffCheckPill({ project, events, staff }: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly staff: Staff
}) {
  const words = staffCheckStatusWords(project, events, staff)
  if (words === null) return null
  return html`<span class=${`chip staff-check staff-check-state ${words.state}`} title=${String(words.title)}>
    ${String(words.label)}</span>`
}
export const staffCheckPill = (props: Parameters<typeof StaffCheckPill>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffCheckPill} ...${props} key=${key} />`

const initials = (member: Staff): string => {
  const word = member.model.split(/[\s-]/).find((part) => part.length > 0) ?? member.name
  return word.slice(0, 2).toUpperCase()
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
    <div class="howadd"><b>The host is your first staff member.</b> To add another, tell the host how to start it and any custom instruction, for example:<q>Add codex with gpt-5, started with <code>codex --model gpt-5 {prompt}</code>. ${staffInstructionLabel}: keep each answer under 200 lines.</q> The host starts it once and checks it before it appears here. Roles are given to staff in the workflow step. ${tellHostWords('changeAnything')}</div>
    <div class="grid sgrid" aria-label="Staff">
      ${ordered.map((member) => {
        const host = isHost(member)
        return html`<article class="card scard" key=${member.key}>
          <div class="shd">
            <span class="av2" aria-hidden="true">${initials(member)}</span>
            <div class="nm">
              <h3>${member.name}</h3>
              ${host ? html`<span class="badge">Host</span>` : null}
              <small class="model">${member.model}</small>
            </div>
            ${staffCheckPill({ project: props.project, events: props.events, staff: member })}
          </div>
          <p class="why">${member.why}</p>
          <div class="sf">
            <span class="lbl">Starts with</span>
            ${host ? html`<span>${member.launch}</span>` : html`<code class="launch">${member.launch}</code>`}
          </div>
          <div class="sf">
            <span class="lbl">${staffInstructionLabel}</span>
            <span class=${member.brief._tag === 'None' ? 'none' : undefined}>${staffInstructionWords(member)}</span>
          </div>
        </article>`
      })}
    </div>
  </section>`
}
