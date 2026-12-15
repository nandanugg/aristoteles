// The onboarding activate step: what is counted, the one acceptance ("Accept and activate")
// and its refusal. The owner accepts everything together; every change goes through the host.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result } from 'effect'
import {
  Rationale, projectLine,
  type Direction, type Project, type Refusal, type Role, type Staff, type Summary,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { tellHostWords } from '../../words/project.ts'

const NEXT = projectLine.Onboarding.moves.next.submission

const readyForAcceptance = (project: Project): boolean => {
  if (project.phase._tag !== 'Onboarding') return false
  const onboarding = [...project.proposals.values()].filter((proposal) => proposal.subject._tag === 'Onboarding')
  if (onboarding.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')) return false
  if (onboarding.some(({ questions }) => [...questions.values()].some((question) => question.state._tag === 'Open')))
    return false
  const live = onboarding.filter(({ phase }) => phase._tag !== 'Removed')
  return live.some(({ subject }) => subject.value._tag === 'Direction')
}

export const onboardingActivate = ({
  project, directions, roles, staff, submit, markerFiles,
}: {
  readonly project: Project
  readonly directions: readonly Direction[]
  readonly roles: readonly { readonly role: Role; readonly summary: Summary; readonly fixed: boolean }[]
  readonly staff: readonly Staff[]
  readonly submit: ScreenProps['submit']
  readonly markerFiles: ScreenProps['markerFiles']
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
  const acceptAndActivate = async () => {
    if (busy || !ready) return
    setBusy(true)
    setFailure(null)
    try {
      const files = await markerFiles()
      const response = await submit({ read: project.read, line: 'Project', _tag: NEXT.move, move: NEXT.move, input: { files } })
      setFailure(Result.isFailure(response) ? response.failure.why : null)
    } catch {
      setFailure(Rationale.make('Could not read valid activation files. Refresh and try again.'))
    } finally { setBusy(false) }
  }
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
      <button class="btn primary" disabled=${busy || !ready} onClick=${() => void acceptAndActivate()}>Accept and activate</button>
    </div>
    ${failure ? html`<p role="alert">${failure}</p>` : null}
  </section>`
}
