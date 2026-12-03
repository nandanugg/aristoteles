import { html } from 'htm/preact'
import { useEffect, useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import { staffingPlanOf } from '../../../core/derived/project/staffing.ts'
import { questionAddressText } from '../../words/project.ts'
import { questionsFor } from '../../../core/derived/project/next-step.ts'
import {
  DutyText, EventNumber, Introduction, Role, RoleKey, ReadPosition, StaffKey, SubscriptionKey,
  SubagentCount, Summary, SessionCount, VersionNumber, WindowMinutes, WindowShare,
  projectLine, type Of, type Project, type Submission,
  parentOf, taskMembership,
} from '../../../core/schema/project.ts'
import { ActivationPanel } from './project-activation.ts'
import { ProposalCard } from './project-proposal.ts'
import { StaffingEditor, StaffingView } from './project-staffing.ts'
import { ActCard } from './project-act.ts'
import { RoleCard } from './project-roles.ts'
import { QuestionCard } from './project-question.ts'
import { TaskPanel, TaskTree } from './task.ts'
import type { ProposalReply } from './project-api.ts'
import type { ScreenProps } from './project-shell.ts'

const decodeOpening = Schema.decodeUnknownResult(projectLine.null.moves.open.input, { onExcessProperty: 'error' })

// The onboarding screen shows the proposals the host sends the owner and the owner's own drafts
// the host sent back. A draft is shown with its review facts and a way to send it again, so a
// review that breaks loses neither its findings nor the owner's way back to the host.
export function onboardingProposals(project: Project) {
  return [...project.proposals.values()].filter(({ phase, proposer, subject }) =>
    subject._tag === 'Onboarding' && (
      phase._tag === 'WaitingForOwner' || phase._tag === 'Accepted' ||
      (phase._tag === 'Drafting' && proposer._tag === 'Human')))
}

// The onboarding screen: the proposals the host sends the owner, each with its own moves,
// the roles and their responsibilities as proposals, and the staffing sketch. A card reads
// the domain's proposal; the moves it offers are the proposal line's own submissions.
function renderOnboarding({ project, history, submit, markerFiles, openDirection }: ScreenProps): ReturnType<typeof html> {
  const proposals = [...project.proposals.values()]
  const shown = onboardingProposals(project)
  const directions = shown.filter(({ subject }) => subject.value._tag === 'Direction')
  const staffing = shown.filter(({ phase, subject }) => subject.value._tag === 'Staffing' &&
    (phase._tag === 'WaitingForOwner' || phase._tag === 'Drafting'))
  const staffingWaiting = staffing.filter(({ phase }) => phase._tag === 'WaitingForOwner')
  const staffingDraft = staffing.find(({ phase }) => phase._tag === 'Drafting')
  const staffingReviewing = proposals.filter(({ phase, subject }) =>
    subject._tag === 'Onboarding' && subject.value._tag === 'Staffing' && phase._tag === 'Reviewing')
  // A second staffing change cannot stack on the one already with the host or waiting for the
  // owner's answer; a draft the host sent back is the owner's to edit and send again.
  const staffingPending = staffingWaiting.length > 0 || staffingReviewing.length > 0
  const responsibilities = shown.filter(({ subject }) => subject.value._tag === 'Responsibility')
  const other = shown.filter(({ subject }) =>
    subject.value._tag !== 'Direction' && subject.value._tag !== 'Staffing' && subject.value._tag !== 'Responsibility')
  const acceptedStaffing = project.staffing._tag === 'StaffingAccepted' ? project.staffing : undefined
  const draftPlan = staffingDraft?.subject.value._tag === 'Staffing' ? staffingDraft.subject.value : undefined
  const [editing, setEditing] = useState(false)
  const card = (proposal: (typeof shown)[number]) => html`<${ProposalCard} key=${proposal.key}
    proposal=${proposal} project=${project} read=${project.read} submit=${submit} openDirection=${openDirection} />`
  return html`<section class="review-stage" aria-label="Onboarding">
    <header class="review-heading"><div><h2>Review the onboarding</h2>
      <p>The host prepares the directions, roles and staffing; you accept, send back or remove them.</p></div>
      <span class="chip">${project.phase._tag}</span></header>
    ${[...project.acts.values()].filter(({ phase }) => phase._tag === 'Asked').map((act) =>
      html`<${ActCard} key=${act.key} act=${act} project=${project} read=${project.read} submit=${submit} />`)}
    <section aria-label="Directions">
      <h2 class="col-title">Directions</h2>
      ${directions.length ? html`<div>${directions.map(card)}</div>`
        : html`<p class="muted">No direction waits for you. The host drafts one from the repository.</p>`}
    </section>
    <section aria-label="Roles">
      ${responsibilities.length ? html`<div>${responsibilities.map(card)}</div>` : null}
      <${RoleCard} project=${project} submit=${submit} />
    </section>
    <section aria-label="Staffing">
      <div class="review-heading"><div><h2 class="col-title">Staffing</h2>
        <p>Every role once, the staff that serves it, its subagents and its subscription estimate.</p></div>
        <span class="review-tags">
          ${acceptedStaffing ? html`<span class="chip">Accepted · version ${acceptedStaffing.version.number}</span>` : html`<span class="chip">Opening plan</span>`}
          <button class="btn" disabled=${project.phase._tag === 'Ended' || staffingPending}
            onClick=${() => setEditing(!editing)}>
            ${editing ? 'Close the editor' : 'Edit the staffing'}</button></span></div>
      ${editing ? html`<${StaffingEditor} project=${project} plan=${draftPlan ?? staffingPlanOf(project)}
        draftKey=${staffingDraft?.key} submit=${submit} onClose=${() => setEditing(false)} />`
        : html`<${StaffingView} plan=${staffingPlanOf(project)} project=${project} />`}
      ${staffing.length ? html`<div>${staffing.map(card)}</div>` : null}
      ${staffingReviewing.length ? html`<p class="muted" role="status">A staffing change is with the host for review.</p>` : null}
      ${staffingWaiting.length ? html`<p class="muted" role="status">The host sent a staffing change; accept, send back or remove it.</p>` : null}
      ${staffingDraft ? html`<p class="muted" role="status">${staffingDraft.phase._tag === 'Drafting' && staffingDraft.phase.feedback._tag === 'Review'
        ? 'The host sent the staffing change back; read the findings, edit and send it again.'
        : 'The staffing change is a draft; edit and send it again.'}</p>` : null}
    </section>
    ${other.length ? html`<section aria-label="Other proposals">
      <h2 class="col-title">Other proposals</h2>
      <div>${other.map(card)}</div>
    </section>` : null}
    ${[...project.acts.values()].filter(({ phase }) => phase._tag === 'Applied').map((act) =>
      html`<${ActCard} key=${act.key} act=${act} project=${project} read=${project.read} submit=${submit} />`)}
    ${questionsFor(project, project.owner).map(({ question, owner }) => html`<${QuestionCard} key=${questionAddressText({ owner, key: question.key })}
      question=${question} owner=${owner} read=${project.read} submit=${async (submission: Submission) => {
        const result = await submit(submission)
        return Result.isFailure(result) ? result.failure : null
      }} />`)}
    <${ActivationPanel} project=${project} submit=${submit} markerFiles=${markerFiles} />
    ${[...project.tasks.values()].filter(({ key }) => !parentOf(project, key)).map((task) =>
      html`<${TaskTree} key=${task.key} task=${task} project=${project} history=${history}
        submit=${project.phase._tag === 'Active' ? submit : null} />`)}
    ${[...project.tasks.values()].some((task) => taskMembership(project, task) === 'Replaced') ? html`<details>
      <summary>Replaced task parts</summary>
      ${[...project.tasks.values()].filter((task) => taskMembership(project, task) === 'Replaced')
        .map((task) => html`<${TaskPanel} key=${task.key} task=${task} project=${project} history=${history} submit=${null} />`)}
    </details>` : null}
  </section>`
}

export { renderOnboarding as OnboardingView }

const shortName = () => ['Sora', 'Mika', 'Rin', 'Ayu', 'Kai', 'Nara'][Math.floor(Math.random() * 6)]!
const randomKey = (prefix: string) => `${prefix}:${crypto.randomUUID()}`
const responsibility = (summary: string, introduction: string, duties: [string, ...string[]]) => ({
  number: VersionNumber.make(1),
  value: {
    summary: Summary.make(summary), introduction: Introduction.make(introduction),
    duties: duties.map((duty) => DutyText.make(duty)) as [ReturnType<typeof DutyText.make>, ...ReturnType<typeof DutyText.make>[]],
  },
  acceptedIn: EventNumber.make(1),
})
const openingRole = (tag: 'Host' | 'Pipeline' | 'Work', name: string, summary: string, introduction: string, duties: [string, ...string[]]) =>
  Schema.decodeUnknownSync(Role)({ key: randomKey('role'), _tag: tag, name, responsibility: responsibility(summary, introduction, duties) })

// Before the first event there is no Project record to edit. This form prepares the domain's
// single-staff opening: the owner, the Host and Pipeline roles (plus any Work roles), one staff
// card that is assigned every role exactly once, and its subscription with an estimate or the
// words No estimate. The page checks role coverage; the engine still decides.
export function OpeningView({ submit }: {
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}): ReturnType<typeof html> {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [owner, setOwner] = useState('')
  const [ownerReady, setOwnerReady] = useState(false)
  const [staffName, setStaffName] = useState(shortName)
  const [model, setModel] = useState('Claude Code')
  const [launch, setLaunch] = useState('claude')
  const [subagents, setSubagents] = useState('2')
  const [provider, setProvider] = useState('Claude')
  const [account, setAccount] = useState('')
  const [plan, setPlan] = useState('')
  const [window, setWindow] = useState('300')
  const [sessions, setSessions] = useState<'Unlimited' | 'Limited'>('Unlimited')
  const [sessionMax, setSessionMax] = useState('1')
  const [estimateKind, setEstimateKind] = useState<'NoEstimate' | 'Estimated'>('NoEstimate')
  const [estimate, setEstimate] = useState('')
  const [why, setWhy] = useState('')
  const [workRoles, setWorkRoles] = useState<ReadonlyArray<readonly [string, string]>>([])
  useEffect(() => {
    let current = true
    void fetch('/api/project/owner').then(async (response) => {
      if (!response.ok) throw new Error('Could not read the Git-backed owner name.')
      const value: unknown = await response.json()
      if (typeof value !== 'object' || value === null || !('owner' in value) ||
          typeof value.owner !== 'string' || !value.owner.trim())
        throw new Error('Git has no owner name configured for this project.')
      if (current) {
        setOwner(value.owner)
        setOwnerReady(true)
      }
    }).catch((error: unknown) => {
      if (current) setFailure(error instanceof Error ? error.message : 'Could not read the Git-backed owner name.')
    })
    return () => { current = false }
  }, [])
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (busy) return
    setFailure(null)
    const subagentValue = Number(subagents)
    const windowValue = Number(window)
    const maxValue = Number(sessionMax)
    const estimatedShare = Number(estimate) / 100
    if (!owner.trim()) {
      setFailure('Name the owner. The project authenticates as this directory’s Git user.')
      return
    }
    if (!staffName.trim() || !model.trim() || !launch.trim()) {
      setFailure('Name the staff, its model and its launch template.')
      return
    }
    if (!Schema.is(SubagentCount)(subagentValue) || subagentValue < 1) {
      setFailure('The Host and Pipeline staff needs at least one allowed subagent.')
      return
    }
    if (!Schema.is(WindowMinutes)(windowValue)) {
      setFailure('Give the subscription a usage window in whole minutes.')
      return
    }
    if (sessions === 'Limited' && (!Schema.is(SessionCount)(maxValue))) {
      setFailure('A limited subscription needs a session count of at least one.')
      return
    }
    if (estimateKind === 'Estimated' && (!Schema.is(WindowShare)(estimatedShare) || !why.trim())) {
      setFailure('An estimate needs a finite nonnegative share and a basis.')
      return
    }
    const incomplete = workRoles.find(([name, summary]) => !name.trim() !== !summary.trim())
    if (incomplete) {
      setFailure('Give every Work role both a name and its responsibility.')
      return
    }
    const roles = new Map<Of<typeof RoleKey>, Role>()
    const add = (role: Role) => roles.set(role.key, role)
    add(openingRole('Host', 'Host', 'Keeps the project moving', 'Coordinates the owner and the staff.', ['Launch the staff', 'Keep the project journal current']))
    add(openingRole('Pipeline', 'Pipeline', 'Prepares work for staff', 'Turns project guidance into checked work.', ['Assess incoming work', 'Prepare proposals']))
    for (const [name, summary] of workRoles) {
      if (name.trim() && summary.trim())
        add(openingRole('Work', name.trim(), summary.trim(), 'Does this project’s work through its tasks.', [summary.trim()]))
    }
    const names = [...roles.values()].map((role) => role.name.toLowerCase())
    if (new Set(names).size !== names.length) {
      setFailure('Give each role a different name.')
      return
    }
    const subscriptionKey = SubscriptionKey.make(randomKey('subscription'))
    const candidate = {
      owner: { _tag: 'Human', name: owner.trim() },
      roles: [...roles.values()],
      staff: {
        _tag: 'Staff', key: StaffKey.make(randomKey('staff')), name: staffName.trim(),
        model: model.trim(), launch: launch.trim(), subagents: subagentValue,
        roles: [...roles.keys()], subscription: { key: subscriptionKey },
        why: 'The one staff that runs the Host, the Pipeline and every Work role.',
      },
      subscription: {
        key: subscriptionKey, provider: provider.trim(), account: account.trim() || 'default',
        plan: plan.trim() || 'standard', usageWindow: windowValue,
        sessions: sessions === 'Unlimited' ? { _tag: 'Unlimited' } : { _tag: 'Limited', max: maxValue },
        estimate: estimateKind === 'Estimated'
          ? { _tag: 'Estimated', share: estimatedShare, why: why.trim() }
          : { _tag: 'NoEstimate' },
      },
    }
    const decoded = decodeOpening(candidate)
    if (Result.isFailure(decoded)) {
      setFailure('The opening is not a checked configuration yet. Check every field.')
      return
    }
    const configuration = decoded.success
    const covered = new Set(configuration.staff.roles)
    if (covered.size !== configuration.staff.roles.length ||
        covered.size !== configuration.roles.size ||
        [...configuration.roles.keys()].some((key) => !covered.has(key))) {
      setFailure('Assign every project role exactly once.')
      return
    }
    setBusy(true)
    try {
      const result = await submit({ read: ReadPosition.make(0), line: 'Project', move: 'open', input: configuration })
      setFailure(Result.isFailure(result) ? `${result.failure.code} · ${result.failure.why}` : null)
    } finally { setBusy(false) }
  }
  const host = 'Host'
  const pipeline = 'Pipeline'
  return html`<section class="review-stage onboarding" aria-label="Opening">
    <header class="review-heading"><div><h2>Open the project</h2>
      <p>The owner, the Host and Pipeline roles, one staff card with every role once, and its subscription.</p></div></header>
    <form class="review-stage" onSubmit=${save}>
      <section aria-label="Owner">
        <h3 class="col-title">Owner</h3>
        <label class="field">Owner name<input required readOnly value=${owner}
          placeholder="Reading this directory’s Git user…" /></label>
        <p class="muted">The Git name opens the journal. Change the directory’s Git configuration to open as someone else.</p>
      </section>
      <section aria-label="Roles">
        <div class="review-heading"><h3 class="col-title">Roles</h3>
          <button class="btn" type="button" onClick=${() => setWorkRoles([...workRoles, ['', '']])}>Add a Work role</button></div>
        <div class="staffing-graph">
          <div class="staffing-pair" style=${{ alignItems: 'start' }}>
            <div class="staffing-roles">
              <div class="staffing-role-box"><strong>${host}</strong><span class="muted">Host</span></div>
              <div class="staffing-role-box"><strong>${pipeline}</strong><span class="muted">Pipeline</span></div>
              ${workRoles.map(([name, summary], index) => html`<div class="staffing-role-box" key=${index}>
                <label class="field">Work role name<input value=${name} placeholder="Writer"
                  onInput=${(event: Event) => setWorkRoles(workRoles.map((row, i) => i === index
                    ? [ (event.currentTarget as HTMLInputElement).value, row[1] ] as const : row))} /></label>
                <label class="field">Responsibility<input value=${summary} placeholder="Writes the project’s documentation"
                  onInput=${(event: Event) => setWorkRoles(workRoles.map((row, i) => i === index
                    ? [ row[0], (event.currentTarget as HTMLInputElement).value ] as const : row))} /></label>
                <button class="btn" type="button" onClick=${() => setWorkRoles(workRoles.filter((_, i) => i !== index))}>Remove</button>
              </div>`)}
            </div>
            <article class="staffing-card" aria-label="Staff">
              <div class="staffing-card-head"><h3>${staffName || 'The staff'}</h3><span class="muted">one staff</span></div>
              <label class="field">Human name<input required value=${staffName}
                onInput=${(event: Event) => setStaffName((event.currentTarget as HTMLInputElement).value)} /></label>
              <button class="btn" type="button" onClick=${() => setStaffName(shortName())}>Another random name</button>
              <label class="field">Model<input required value=${model}
                onInput=${(event: Event) => setModel((event.currentTarget as HTMLInputElement).value)} /></label>
              <label class="field">Launch template<input class="staffing-launch" required value=${launch} placeholder="Command with {session}"
                onInput=${(event: Event) => setLaunch((event.currentTarget as HTMLInputElement).value)} /></label>
              <label class="field">Allowed subagents<input type="number" min="1" value=${subagents}
                onInput=${(event: Event) => setSubagents((event.currentTarget as HTMLInputElement).value)} /></label>
              <ul class="staffing-card-roles" aria-label="Assigned roles">
                <li>${host}</li><li>${pipeline}</li>${workRoles.filter(([name]) => name.trim()).map(([name], index) =>
                  html`<li key=${index}>${name}</li>`)}
              </ul>
            </article>
          </div>
        </div>
      </section>
      <section class="staffing-cost" aria-label="Subscription">
        <div class="staffing-cost-head"><h3>Subscription</h3><span class="muted">one subscription for the one staff</span></div>
        <div class="staffing-cost-row">
          <label class="field">Provider<select value=${provider} onChange=${(event: Event) => setProvider((event.currentTarget as HTMLSelectElement).value)}>
            <option>Claude</option><option>ChatGPT</option><option>local</option></select></label>
          <label class="field">Account<input value=${account} placeholder="default"
            onInput=${(event: Event) => setAccount((event.currentTarget as HTMLInputElement).value)} /></label>
          <label class="field">Plan<input value=${plan} placeholder="standard"
            onInput=${(event: Event) => setPlan((event.currentTarget as HTMLInputElement).value)} /></label>
          <label class="field">Usage window (minutes)<input type="number" min="1" value=${window}
            onInput=${(event: Event) => setWindow((event.currentTarget as HTMLInputElement).value)} /></label>
        </div>
        <div class="staffing-cost-row">
          <label class="field">Sessions<select value=${sessions} onChange=${(event: Event) => setSessions((event.currentTarget as HTMLSelectElement).value === 'Limited' ? 'Limited' : 'Unlimited')}>
            <option>Unlimited</option><option>Limited</option></select></label>
          ${sessions === 'Limited' ? html`<label class="field">Session limit<input type="number" min="1" value=${sessionMax}
            onInput=${(event: Event) => setSessionMax((event.currentTarget as HTMLInputElement).value)} /></label>` : html`<span class="muted">Unlimited sessions.</span>`}
        </div>
        <div class="staffing-cost-row">
          <label class="field">Estimate<select value=${estimateKind} onChange=${(event: Event) => setEstimateKind((event.currentTarget as HTMLSelectElement).value === 'Estimated' ? 'Estimated' : 'NoEstimate')}>
            <option value="NoEstimate">No estimate</option><option value="Estimated">Estimated</option></select></label>
          ${estimateKind === 'Estimated' ? html`
            <label class="field">Share of the window (%)<input type="number" min="0" step="0.1" value=${estimate}
              onInput=${(event: Event) => setEstimate((event.currentTarget as HTMLInputElement).value)} /></label>
            <label class="field">Why this estimate<input value=${why}
              onInput=${(event: Event) => setWhy((event.currentTarget as HTMLInputElement).value)} /></label>`
            : html`<span class="muted">The project starts with no estimate.</span>`}
        </div>
      </section>
      <div class="review-footer">
        ${failure ? html`<p role="alert">${failure}</p>` : html`<span class="muted">Host, Pipeline and every Work role are assigned to this one staff.</span>`}
        <button class="btn primary" disabled=${busy || !ownerReady}>${busy ? 'Opening…' : 'Open the project'}</button>
      </div>
    </form>
  </section>`
}
