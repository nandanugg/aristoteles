// The activation card: the phase and step the engine is in, the single onboarding acceptance
// ("Accept and activate"), implicit instruction-file approval, and the Start work control.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result } from 'effect'
import {
  ApprovedFiles, Markdown, Name, Rationale, Refusal, Submission, approvedProposals, boundHostSession, hostRole, hostSession,
  projectLine, projectStaffing, rolesOf, staffOf,
  type Of, type Project, type ProjectPhase, type ProposalValue,
} from '../../../core/schema/project.ts'
import { icons, icon } from './icons.ts'
import { summaryView } from './summary.ts'

const NEXT = projectLine.Onboarding.moves.next.submission
const START = projectLine.Active.moves.start.submission

export const activationStep = (phase: ProjectPhase): string => {
  switch (phase._tag) {
    case 'Onboarding': return 'Accept and activate the onboarding drafts.'
    case 'Activating': return 'The host marks the approved files and acknowledges activation.'
    case 'RollingBack': return 'The server restores the approved files and returns the project to onboarding.'
    case 'Active': return 'Setup is active; work has not started.'
    case 'Started': return 'Work is open.'
  }
}

const phaseWords = (phase: ProjectPhase): string =>
  phase._tag === 'Active' ? 'Active · work NotStarted' : phase._tag

const count = (n: number, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`

// What an accepted value shows under its title: a direction's summary, a responsibility's or
// role's summary and duties, the staffing counts, or a contract's promises.
export const valueDetail = (value: ProposalValue) => {
  switch (value._tag) {
    case 'Direction':
      return summaryView({ summary: value.summary })
    case 'Role':
    case 'Responsibility':
      return html`${summaryView({ summary: value.summary })}
        <ul>${value.duties.map((duty) => html`<li key=${duty}>${duty}</li>`)}</ul>`
    case 'Staffing':
      return Markdown.make(`${count(value.staff.size, 'staff', 'staff')} · ${count(value.subscriptions.size, 'subscription')}`)
    case 'Contract':
      return Markdown.make(value.promises.join(' · '))
    case 'Settings':
      return Markdown.make(`Retry limit ${value.retryLimit} · host wait ${value.hostWait} minutes`)
  }
}

// The engine's approved set, or null when onboarding is still open or a shared guidance value is
// missing from the shared store. Null must stay visible: an empty list would show a project
// with missing guidance as one that approved nothing.
export const approvedVersions = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, phase: ProjectPhase,
): readonly NonNullable<ReturnType<typeof approvedProposals>>[number][] | null =>
  phase._tag === 'Onboarding' ? approvedProposals(project, guidance)
    : phase._tag === 'Active' || phase._tag === 'Started' || phase._tag === 'Activating'
      ? approvedProposals(project, guidance, phase.approvedIn)
      : null

const hostReadyForStart = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): boolean => {
  const phase = project.phase
  if (phase._tag !== 'Active') return false
  if (boundHostSession(project, guidance)) return true
  const host = staffOf(project, hostRole(project).key, guidance)
  return [...project.sessions.values()].some((session) =>
    session.staff === host?.key && session._tag === 'Ended' && session.startedIn > phase.approvedIn)
}

const hostWords = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): string => {
  const host = hostSession(project, guidance)
  switch (host?._tag) {
    case 'Live': return 'The host is live.'
    case 'Paused': return 'The host is paused.'
    case 'Starting': return 'The host is starting.'
    case 'Ended': return 'The host session ended.'
    default: return 'No host session yet.'
  }
}

const readyForAcceptance = (project: Project): boolean => {
  if (project.phase._tag !== 'Onboarding') return false
  const onboarding = [...project.proposals.values()].filter((proposal) => proposal.subject._tag === 'Onboarding')
  if (onboarding.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')) return false
  if (onboarding.some(({ questions }) => [...questions.values()].some((question) => question.state._tag === 'Open')))
    return false
  const live = onboarding.filter(({ phase }) => phase._tag !== 'Removed')
  return live.some(({ subject }) => subject.value._tag === 'Direction')
}

const counts = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): readonly { readonly label: string; readonly value: number }[] => {
  const directions = [...project.proposals.values()].filter(({ subject, phase }) =>
    subject._tag === 'Onboarding' && phase._tag !== 'Removed' && subject.value._tag === 'Direction')
  const relations = directions.reduce((total, proposal) =>
    total + (proposal.subject.value._tag === 'Direction' ? proposal.subject.value.relations.length : 0), 0)
  return [
    { label: 'Directions', value: directions.length },
    { label: 'Roles', value: rolesOf(project).length },
    { label: 'Staff', value: projectStaffing(project, guidance)?.staff.size ?? 0 },
    { label: 'Relations', value: relations },
  ]
}

function ActivationPanel({ project, guidance, submit, markerFiles }: {
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<Result.Result<Project, Refusal>>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}): ReturnType<typeof html> {
  const [failure, setFailure] = useState<Refusal['why'] | null>(null)
  const [busy, setBusy] = useState(false)
  const { phase: activation, read } = project
  const send = async (submission: Extract<Submission, { line: 'Project' }>) => {
    setBusy(true)
    setFailure(null)
    try {
      const response = await submit(submission)
      setFailure(Result.isFailure(response) ? response.failure.why : null)
    } finally { setBusy(false) }
  }
  const acceptAndActivate = async () => {
    setBusy(true)
    setFailure(null)
    try {
      const files = await markerFiles()
      const response = await submit({ read, line: 'Project', _tag: 'next', move: NEXT.move, input: { files } })
      setFailure(Result.isFailure(response) ? response.failure.why : null)
    } catch {
      setFailure(Rationale.make('Could not read valid activation files. Refresh and try again.'))
    } finally { setBusy(false) }
  }
  const ready = readyForAcceptance(project)
  const pending = activation._tag === 'Onboarding' && !ready
  return html`<section aria-label="Activation" class="activation">
    <header class="activation-head">
      <h2>${icon(icons.power, 18)} Activation</h2>
      <span class="chip">${activation._tag}</span>
    </header>
    <p class="activation-step"><span>Phase · ${phaseWords(activation)}</span>
      <span>Step · ${activationStep(activation)}</span></p>
    ${activation._tag === 'Onboarding' ? html`
      <div class="activation-counts" aria-label="Onboarding counts">
        <ul>${counts(project, guidance).map(({ label, value }) => html`<li key=${label}>
          <strong>${value}</strong> <span class="muted">${label}</span></li>`)}</ul>
        <p class="muted">Accepting creates the folder's shared workflow and marks the instruction
          files the host needs; every later project in this folder uses the same workflow.</p>
      </div>
      ${pending ? html`<p class="muted">The host is still drafting or a question waits for your answer.</p>` : null}
      ${ready ? html`<div class="activation-actions">
        <button class="btn primary" disabled=${busy} onClick=${() => void acceptAndActivate()}>Accept and activate</button>
      </div>` : null}
    ` : null}
    ${activation._tag === 'Activating' ? html`<p>Setup files are approved. Waiting for the host to acknowledge
      activation. The server resumes this step and marks the files; no page action is needed.</p>` : null}
    ${activation._tag === 'RollingBack' ? html`<div>
      <p>Activation was refused. The server is restoring the approved files and returns the project to
        onboarding.</p>
      <p role="alert">${activation.why}</p>
    </div>` : null}
    ${activation._tag === 'Active' ? html`<div class="activation-actions">
      <p>${hostWords(project, guidance)}</p>
      ${hostReadyForStart(project, guidance)
        ? html`<button class="btn primary" disabled=${busy} onClick=${() =>
          void send({ read, line: 'Project', _tag: 'start', move: START.move, input: {} })}>Start work</button>`
        : html`<p class="muted">Waiting for a live host session before work can start.</p>`}
    </div>` : null}
    ${activation._tag === 'Started' ? html`<div class="activation-actions">
      <p>${hostWords(project, guidance)}</p>
    </div>` : null}
    ${failure ? html`<p role="alert">${failure}</p>` : null}
  </section>`
}
export const activationPanel = (props: Parameters<typeof ActivationPanel>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ActivationPanel} ...${props} key=${key} />`
