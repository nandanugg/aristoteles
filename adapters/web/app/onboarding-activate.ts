// The onboarding activate step: what is counted, the one acceptance ("Accept and activate")
// and its refusal. The owner accepts everything together; every change goes through the host.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import {
  type ApprovedFiles, type Direction, type Of, type Project, type Refusal, type Role, type Staff,
  type Submission, type Summary,
} from '../../../core/schema/project.ts'
import type { ProposalReply } from './project-api.ts'
import { tellHostWords } from '../../words/project.ts'
import { acceptAndActivate, readyForAcceptance } from './activation-accept.ts'

export const onboardingActivate = ({
  project, directions, roles, staff, submit, markerFiles,
}: {
  readonly project: Project
  readonly directions: readonly Direction[]
  readonly roles: readonly { readonly role: Role; readonly summary: Summary; readonly fixed: boolean }[]
  readonly staff: readonly Staff[]
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}): ReturnType<typeof html> => {
  const [failure, setFailure] = useState<Refusal['why'] | null>(null)
  const [busy, setBusy] = useState(false)
  const ready = readyForAcceptance(project)
  const relations = directions.reduce((total, direction) => total + direction.relations.length, 0)
  const counts = [
    { label: 'directions', value: directions.length },
    { label: 'roles', value: roles.length },
    { label: 'staff', value: staff.length },
    { label: 'relations', value: relations },
  ]
  return html`<section aria-label="Activate" class="activation">
    <ul class="recap" aria-label="Onboarding counts">
      ${counts.map(({ label, value }) => html`<li key=${label}><b>${value}</b><span>${label}</span></li>`)}
    </ul>
    <div class="sintro">
      <p class="lead">Activating starts the work.</p>
      <ul class="pts">
        <li>The host can begin taking your goals.</li>
        <li>Every project in this folder runs on this workflow.</li>
        <li>Any later change is drafted by the host and comes back to you.</li>
      </ul>
    </div>
    ${ready ? null : html`<p class="muted" role="status">The host is still drafting or a question waits. ${tellHostWords('decide')}</p>`}
    <div class="actions">
      <p>This is the only acceptance: directions, roles, staff and workflow are accepted together.</p>
      <button class="btn primary" disabled=${busy || !ready}
        onClick=${() => void acceptAndActivate({ project, submit, markerFiles, busy, setBusy, setFailure })}>Accept and activate</button>
    </div>
    ${failure ? html`<p role="alert">${failure}</p>` : null}
  </section>`
}
