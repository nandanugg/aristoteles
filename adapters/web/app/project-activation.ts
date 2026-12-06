// The activation card: the phase and step the engine is in, the onboarding proposals that gate
// activation, the checked Project next/start/end submissions, and the approved files. The server
// owns the rollback and the resume; the page only shows those states.
import { html } from 'htm/preact'
import { useEffect, useState } from 'preact/hooks'
import { Result } from 'effect'
import {
  ApprovedFiles, Markdown, Name, Rationale, Refusal, Submission, approvedProposals, boundHostSession, declaredTargets, hostRole, hostSession,
  aiStaffOf, projectLine, roleOf, staffingVersion,
  type ApprovedFile, type ApprovedTargets, type Of, type Project, type ProjectPhase, type Proposal,
  type ProposalValue, type Version,
} from '../../../core/schema/project.ts'
import { acceptedDirections } from '../../../core/derived/project/next-step.ts'
import { icons, icon } from './icons.ts'
import { inline } from './markdown.ts'

// One transport: the shell's submit continuation. The gear passes it too, so an activation
// from Settings folds the committed events into the same page.
// The line's own moves, so a card cannot offer a Project submission the table does not carry.
const NEXT = projectLine.Onboarding.moves.next.submission
const NEXT_TARGETS = projectLine.Active.moves.next.submission
const START = projectLine.Active.moves.start.submission
const END = projectLine.Started.moves.end.submission
// The same `next` word approves targets after activation; the phase keeps its tag.
type NextSubmission = Extract<Submission, { line: 'Project', move: 'next' }>

export const activationStep = (phase: ProjectPhase): string => {
  switch (phase._tag) {
    case 'Onboarding': return 'Accept the onboarding proposals, then review the activation files and targets.'
    case 'Activating': return 'The host marks the approved files and acknowledges activation.'
    case 'RollingBack': return 'The server restores the approved files and returns the project to onboarding.'
    case 'Active': return 'Setup is active; work has not started.'
    case 'Started': return 'Work is open.'
    case 'Ended': return 'The project ended.'
  }
}

const phaseWords = (phase: ProjectPhase): string =>
  phase._tag === 'Active' ? 'Active · work NotStarted' : phase._tag

const stepWords = (project: Project): string =>
  project.phase._tag === 'Onboarding' && approvedProposals(project)
    ? 'Review the activation files and targets, then approve them.'
    : activationStep(project.phase)

const valueTitle = (project: Project, value: ProposalValue): string =>
  value._tag === 'Direction' ? value.name
    : value._tag === 'Staffing' ? 'Staffing arrangement'
      : value._tag === 'Contract' ? 'Contract'
        : value._tag === 'Settings' ? 'Project settings'
          : value._tag === 'Role' ? `${value.name} role`
            : `${roleOf(project, value.role)?.name ?? value.role} responsibility`

const proposalTitle = (project: Project, proposal: Proposal): string =>
  valueTitle(project, proposal.subject.value)

const count = (n: number, one: string, many = one + 's'): string => `${n} ${n === 1 ? one : many}`

// What an accepted value shows under its title: a direction's summary, a responsibility's or
// role's summary and duties, the staffing counts, or a contract's promises. A role carries the
// same fields as a responsibility and names itself in the title.
export const valueDetail = (value: ProposalValue) => {
  switch (value._tag) {
    case 'Direction':
      return inline({ text: value.summary })
    case 'Role':
    case 'Responsibility':
      return html`${inline({ text: value.summary })}
        <ul>${value.duties.map((duty) => html`<li key=${duty}>${duty}</li>`)}</ul>`
    case 'Staffing':
      return Markdown.make(`${count(value.staff.size, 'staff', 'staff')} · ${count(value.subscriptions.size, 'subscription')}`)
    case 'Contract':
      return Markdown.make(value.promises.join(' · '))
    case 'Settings':
      return Markdown.make(`Retry limit ${value.retryLimit} · host wait ${value.hostWait} minutes`)
  }
}

// What still stands between onboarding and activation. approvedProposals is the engine's own
// gate: a direction, the staffing arrangement and every other open proposal accepted.
const gateWords = (project: Project): readonly string[] => {
  const pending = [...project.proposals.values()]
    .filter(({ phase }) => phase._tag !== 'Accepted' && phase._tag !== 'Removed')
  const hasDirection = [...project.proposals.values()].some(({ phase, subject }) =>
    subject.value._tag === 'Direction' && phase._tag !== 'Removed')
  return [
    ...(staffingVersion(project) ? [] : ['the staffing arrangement']),
    ...(hasDirection ? [] : ['a direction']),
    ...pending.map((proposal) => `${proposalTitle(project, proposal)} (${proposal.phase._tag})`),
  ]
}

const approvedVersions = (project: Project, phase: ProjectPhase): readonly Version<ProposalValue>[] =>
  phase._tag === 'Onboarding' ? approvedProposals(project) ?? []
    : phase._tag === 'Ended' ? [] : approvedProposals(project, phase.approvedIn) ?? []

const filesOf = (phase: ProjectPhase, reviewed: Of<typeof ApprovedFiles> | null): readonly ApprovedFile[] | null =>
  phase._tag === 'Onboarding' ? reviewed
    : phase._tag === 'Ended' ? null : phase.files

// The engine's own two legal start bases (core/state/project-activation.ts): a bound live host
// session, or a host session that ended after the activation was approved. The page shows Start
// only where the engine would accept it.
const hostReadyForStart = (project: Project): boolean => {
  const phase = project.phase
  if (phase._tag !== 'Active' || phase.work._tag !== 'NotStarted') return false
  if (boundHostSession(project)) return true
  const host = aiStaffOf(project, hostRole(project).key)
  return [...project.sessions.values()].some((session) =>
    session.staff === host?.key && session._tag === 'Ended' && session.startedIn > phase.approvedIn)
}

const hostWords = (project: Project): string => {
  const host = hostSession(project)
  switch (host?._tag) {
    case 'Live': return 'The host is live.'
    case 'Paused': return 'The host is paused.'
    case 'Starting': return 'The host is starting.'
    case 'Ended': return 'The host session ended.'
    default: return 'No host session yet.'
  }
}

const allSessionsEnded = (project: Project): boolean =>
  [...project.sessions.values()].every((session) => session._tag === 'Ended')

function ActivationPanel({ project, submit, markerFiles }: {
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<Result.Result<Project, Refusal>>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}): ReturnType<typeof html> {
  const [reviewed, setReviewed] = useState<Of<typeof ApprovedFiles> | null>(null)
  const [reviewTargets, setReviewTargets] = useState<Of<typeof ApprovedTargets> | null>(null)
  const [approvedTargets, setApprovedTargets] = useState<Of<typeof ApprovedTargets> | null>(null)
  const [failure, setFailure] = useState<Refusal['why'] | null>(null)
  const [busy, setBusy] = useState(false)
  const { phase: activation, read } = project
  const directions = acceptedDirections(project).sort((left, right) =>
    Number(left.acceptedIn) - Number(right.acceptedIn))
  const declared = declaredTargets(directions.map(({ value }) => value))
  const latestDirection = directions.at(-1)?.acceptedIn ?? 0
  useEffect(() => {
    setReviewed(null)
    setReviewTargets(null)
    setFailure(null)
  }, [activation._tag])
  // A committed target approval or a newly accepted direction changes the basis: the
  // owner's local choices and the last refusal no longer describe it.
  useEffect(() => {
    setApprovedTargets(null)
    setFailure(null)
  }, [project.changedIn, latestDirection])
  const send = async (submission: Extract<Submission, { line: 'Project' }>) => {
    setBusy(true)
    setFailure(null)
    try {
      const response = await submit(submission)
      setFailure(Result.isFailure(response) ? response.failure.why : null)
    } finally { setBusy(false) }
  }
  const reviewFiles = async () => {
    setBusy(true)
    try {
      // The shared ApprovedFiles schema decodes the inventory; the owner sees exactly the paths,
      // hashes and prior marks that the Project next submission will carry.
      setReviewed(await markerFiles())
      // The owner may approve a subset of the target names the accepted directions declare.
      setReviewTargets(declared.map(({ name }) => Name.make(name)))
      setFailure(null)
    } catch {
      setFailure(Rationale.make('Could not read valid activation files. Refresh and try again.'))
    } finally { setBusy(false) }
  }
  const files = filesOf(activation, reviewed)
  const versions = approvedVersions(project, activation)
  const onboardingTargets = versions.flatMap(({ value }) => value._tag === 'Direction' ? value.targets : [])
  const chosen = reviewTargets ?? onboardingTargets.map(({ name }) => Name.make(name))
  const approved: Of<typeof ApprovedTargets> = approvedTargets ?? (activation._tag === 'Active' || activation._tag === 'Started'
    ? activation.targets : [])
  const gate = activation._tag === 'Onboarding' ? gateWords(project) : []
  const canReview = activation._tag === 'Onboarding' && approvedProposals(project) !== null
  return html`<section aria-label="Activation" class="activation">
    <header class="activation-head">
      <h2>${icon(icons.power, 18)} Activation</h2>
      <span class="chip">${activation._tag}</span>
    </header>
    <p class="activation-step"><span>Phase · ${phaseWords(activation)}</span>
      <span>Step · ${stepWords(project)}</span></p>
    ${activation._tag === 'Onboarding' && !canReview ? html`<div class="activation-gate">
      <p>Accept the onboarding proposals before activation.</p>
      ${gate.length ? html`<ul>${gate.map((words) => html`<li key=${words}>${words}</li>`)}</ul>` : null}
    </div>` : null}
    ${versions.length ? html`<div class="activation-proposals" aria-label="Accepted proposals">
      <h3 class="section-title">Accepted proposals</h3>
      <ul>${versions.map((version) => html`<li key=${version.number + ':' + version.acceptedIn}>
        <strong>${valueTitle(project, version.value)}</strong>
        <span class="muted">v${version.number} · accepted in ${version.acceptedIn}</span>
        <div>${valueDetail(version.value)}</div>
      </li>`)}</ul>
    </div>` : null}
    ${files ? html`<div class="activation-files" aria-label="Approved files">
      <h3 class="section-title">Approved files</h3>
      <ul>${files.map((file) => html`<li key=${file.path}>
        <code>${file.path}</code>
        <span class="chip">${file.before}</span>
        <span class="activation-hash">${file.hash}</span>
      </li>`)}</ul>
    </div>` : null}
    ${activation._tag === 'Onboarding' && canReview ? html`<div class="activation-actions">
      ${reviewed ? html`<div class="activation-targets" aria-label="Approved targets">
          <h3 class="section-title">Targets</h3>
          <p class="muted">Approve the targets a task may write.</p>
          <ul>${onboardingTargets.map((target) => html`<li key=${target.name}>
            <label><input type="checkbox" checked=${chosen.includes(target.name)}
              onChange=${() => setReviewTargets(chosen.includes(target.name)
                ? chosen.filter((name) => name !== target.name)
                : [...chosen, target.name])} /> ${target.name}
              <span class="chip">${target.access}</span><span class="chip">${target.count}</span></label>
            <span class="muted">${target.summary}</span></li>`)}</ul>
        </div>
        <button class="btn" disabled=${busy} onClick=${reviewFiles}>Review again</button>
        <button class="btn primary" disabled=${busy} onClick=${() =>
          void send({ read, line: 'Project', move: NEXT.move, input: { files: reviewed!, targets: chosen } } as NextSubmission)}>Approve and activate</button>`
        : html`<button class="btn primary" disabled=${busy} onClick=${reviewFiles}>Review activation files</button>`}
    </div>` : null}
    ${activation._tag === 'Activating' ? html`<p>Setup files are approved. Waiting for the host to acknowledge
      activation. The server resumes this step and marks the files; no page action is needed.</p>` : null}
    ${activation._tag === 'RollingBack' ? html`<div>
      <p>Activation was refused. The server is restoring the approved files and returns the project to
        onboarding.</p>
      <p role="alert">${activation.why}</p>
    </div>` : null}
    ${(activation._tag === 'Active' || activation._tag === 'Started') && declared.length > 0
      ? html`<div class="activation-targets" aria-label="Approved targets">
        <h3 class="section-title">Approved targets</h3>
        <p class="muted">Approve the targets a task may write.</p>
        <ul>${declared.map((target) => html`<li key=${target.name}>
          <label><input type="checkbox" checked=${approved.includes(target.name)}
            onChange=${() => setApprovedTargets(approved.includes(target.name)
              ? approved.filter((name) => name !== target.name)
              : [...approved, target.name])} /> ${target.name}
            <span class="chip">${target.access}</span><span class="chip">${target.count}</span></label>
          <span class="muted">${target.summary}</span></li>`)}</ul>
        <button class="btn primary" disabled=${busy} onClick=${() =>
          void send(activation._tag === 'Started'
            ? { read, line: 'Project', move: NEXT_TARGETS.move, from: 'Started', input: { targets: approved } } as NextSubmission
            : { read, line: 'Project', move: NEXT_TARGETS.move, from: 'Active', input: { targets: approved } } as NextSubmission)}>Approve targets</button>
      </div>` : null}
    ${activation._tag === 'Active' ? html`<div class="activation-actions">
      <p>${hostWords(project)}</p>
      ${hostReadyForStart(project)
        ? html`<button class="btn primary" disabled=${busy} onClick=${() =>
          void send({ read, line: 'Project', move: START.move, input: {} })}>Start work</button>`
        : html`<p class="muted">Waiting for a live host session before work can start.</p>`}
      <button class="btn" disabled=${busy || !allSessionsEnded(project)} onClick=${() =>
        void send({ read, line: 'Project', move: END.move, input: {} })}>End project</button>
      ${allSessionsEnded(project) ? null
        : html`<p class="muted">End every staff session before ending the project.</p>`}
    </div>` : null}
    ${activation._tag === 'Started' ? html`<div class="activation-actions">
      <p>${hostWords(project)}</p>
      <button class="btn" disabled=${busy || !allSessionsEnded(project)} onClick=${() =>
        void send({ read, line: 'Project', move: END.move, input: {} })}>End project</button>
      ${allSessionsEnded(project) ? null
        : html`<p class="muted">End every staff session before ending the project.</p>`}
    </div>` : null}
    ${activation._tag === 'Ended' ? html`<p>Project ended in event ${activation.endedIn}.</p>` : null}
    ${failure ? html`<p role="alert">${failure}</p>` : null}
  </section>`
}
export const activationPanel = (props: Parameters<typeof ActivationPanel>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ActivationPanel} ...${props} key=${key} />`
