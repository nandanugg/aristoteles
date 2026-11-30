import { html } from 'htm/preact'
import { useEffect, useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import { ownerProposals } from '../../../core/derived/project/review.ts'
import { questionAddressText } from '../../words/project.ts'
import { questionsFor } from '../../../core/derived/project/next-step.ts'
import { staffingPlanOf } from '../../../core/derived/project/staffing.ts'
import {
  AccountName, ApprovedFiles, DutyText, EventNumber, Introduction, LaunchText, ModelName, Name,
  PlanName, ProviderName, Rationale, ReadPosition, Role, StaffKey, SubscriptionKey,
  SubagentCount, Summary, VersionNumber, WindowMinutes, WindowShare, type Of, type Project, type Submission,
  parentOf, taskMembership,
} from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { ActivationPanel } from './project-activation.ts'
import { ProposalCard } from './project-proposal.ts'
import { StaffingView } from './project-staffing.ts'
import { ActCard } from './project-act.ts'
import { RoleCard } from './project-roles.ts'
import { QuestionCard } from './project-question.ts'
import { TaskPanel, TaskTree } from './task.ts'
import type { ProposalReply } from './project-api.ts'

function renderOnboarding({ project, history, submit, markerFiles }: {
  readonly project: Project
  readonly history: History
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}): ReturnType<typeof html> {
  return html`<section aria-label="Onboarding">
    <${StaffingView} plan=${staffingPlanOf(project)} project=${project} />
    ${[...project.acts.values()].filter(({ phase }) => phase._tag === 'Asked').map((act) =>
      html`<${ActCard} key=${act.key} act=${act} project=${project} read=${project.read} submit=${submit} />`)}
    ${[...project.acts.values()].filter(({ phase }) => phase._tag === 'Applied').map((act) =>
      html`<${ActCard} key=${act.key} act=${act} project=${project} read=${project.read} submit=${submit} />`)}
    ${ownerProposals(project).map((proposal) => html`<${ProposalCard} key=${proposal.key} proposal=${proposal} project=${project}
      read=${project.read} submit=${submit} />`)}
    ${[...project.proposals.values()].filter(({ phase }) => phase._tag === 'Accepted').map((proposal) =>
      html`<${ProposalCard} key=${proposal.key} proposal=${proposal} project=${project} read=${project.read} submit=${submit} />`)}
    <${RoleCard} project=${project} submit=${submit} />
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

const shortName = () => ['Sora', 'Mika', 'Rin', 'Ayu', 'Kai', 'Nara'][Math.floor(Math.random() * 6)]!
const key = (prefix: string) => `${prefix}:${crypto.randomUUID()}`
const responsibility = (summary: string, introduction: string, duties: [string, ...string[]]) => ({
  number: VersionNumber.make(1),
  value: { summary: Summary.make(summary), introduction: Introduction.make(introduction), duties: duties.map((duty) => DutyText.make(duty)) as [ReturnType<typeof DutyText.make>, ...ReturnType<typeof DutyText.make>[]] },
  acceptedIn: EventNumber.make(1),
})

// Before the first event there is no Project record to edit. This form prepares the actual
// Project.open input, with its domain roles, initial Host staff and subscription.
export function OpeningView({ submit }: {
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}): ReturnType<typeof html> {
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const [owner, setOwner] = useState('')
  const [ownerReady, setOwnerReady] = useState(false)
  const [staffName, setStaffName] = useState(shortName())
  const [model, setModel] = useState('Claude Code')
  const [launch, setLaunch] = useState('claude')
  const [subagents, setSubagents] = useState('1')
  const [provider, setProvider] = useState('Anthropic')
  const [account, setAccount] = useState('')
  const [plan, setPlan] = useState('')
  const [window, setWindow] = useState('300')
  const [estimate, setEstimate] = useState('')
  const [why, setWhy] = useState('')
  useEffect(() => {
    let current = true
    void fetch('/api/project/owner').then(async (response) => {
      if (!response.ok) throw new Error('Could not read the Git-backed owner name.')
      const value: unknown = await response.json()
      if (typeof value !== 'object' || value === null || !('owner' in value) || typeof value.owner !== 'string' || !value.owner.trim())
        throw new Error('Git has no owner name configured for this project.')
      if (current) { setOwner(value.owner); setOwnerReady(true) }
    }).catch((error: unknown) => {
      if (current) setFailure(error instanceof Error ? error.message : 'Could not read the Git-backed owner name.')
    })
    return () => { current = false }
  }, [])
  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setFailure(null)
    const subagentValue = Number(subagents)
    const windowValue = Number(window)
    const estimatedShare = Number(estimate) / 100
    const estimated = estimate.trim().length > 0
    if (!owner.trim() || !Schema.is(SubagentCount)(subagentValue) || subagentValue < 1 ||
        !Schema.is(WindowMinutes)(windowValue) ||
        (estimated && (!Schema.is(WindowShare)(estimatedShare) || !why.trim())) || (!estimated && why.trim())) {
      setFailure('Check the owner, whole-number subagent count and usage window. An estimate needs a finite nonnegative percentage and a basis.')
      setBusy(false)
      return
    }
    const role = (tag: 'Host' | 'Pipeline', name: string, summary: string, intro: string, duties: [string, ...string[]]) =>
      Schema.decodeUnknownSync(Role)({ key: key('role'), _tag: tag, name, responsibility: responsibility(summary, intro, duties) })
    const host = role('Host', 'Host', 'Keeps the project moving', 'Coordinates the owner and staff.', ['Launch staff', 'Keep the project journal current'])
    const pipeline = role('Pipeline', 'Pipeline', 'Prepares work for staff', 'Turns project guidance into checked tasks.', ['Assess incoming work', 'Prepare task proposals'])
    const subscriptionKey = SubscriptionKey.make(key('subscription'))
    const staff = {
      _tag: 'Staff' as const, key: StaffKey.make(key('staff')), name: Name.make(staffName.trim() || shortName()),
      model: ModelName.make(model.trim()), launch: LaunchText.make(launch.trim()), subagents: SubagentCount.make(subagentValue),
      roles: [host.key] as [typeof host.key], subscription: { key: subscriptionKey }, why: Rationale.make('Initial Host staff for project setup.'),
    }
    const subscription = {
      key: subscriptionKey, provider: ProviderName.make(provider.trim()), account: AccountName.make(account.trim() || 'default'),
      plan: PlanName.make(plan.trim() || 'standard'), usageWindow: WindowMinutes.make(windowValue),
      sessions: { _tag: 'Unlimited' as const },
      estimate: estimated
        ? { _tag: 'Estimated' as const, share: WindowShare.make(estimatedShare), why: Rationale.make(why.trim()) }
        : { _tag: 'NoEstimate' as const },
    }
    const roles = new Map([[host.key, host], [pipeline.key, pipeline]])
    const result = await submit({ read: ReadPosition.make(0), line: 'Project', move: 'open', input: {
      owner: { _tag: 'Human', name: Name.make(owner.trim()) }, roles, staff, subscription,
    } })
    setFailure(Result.isFailure(result) ? result.failure.why : null)
    setBusy(false)
  }
  return html`<section class="empty first" aria-label="Opening">
    <style>${`.staffing-sketch-row{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px;align-items:end}.staffing-sketch-row .field{min-width:0}`}</style>
    <h2>Set up the project</h2>
    <p>Create the Git-backed owner, Host and Pipeline roles, and the one Host staff record accepted by the opening event. Other roles remain unstaffed until the host prepares a staffing proposal for the owner.</p>
    <form class="review-stage" onSubmit=${save}>
      <h3>Owner and Host</h3>
      <label class="field">Owner from Git<input required readOnly value=${owner} placeholder="Reading Git configuration…" /></label>
      <div class="staffing-sketch-row">
        <label class="field">Staff name<input required value=${staffName} onInput=${(e: Event) => setStaffName((e.currentTarget as HTMLInputElement).value)} /></label>
        <button class="btn" type="button" onClick=${() => setStaffName(shortName())}>Random name</button>
      </div>
      <label class="field">Model<input required value=${model} onInput=${(e: Event) => setModel((e.currentTarget as HTMLInputElement).value)} /></label>
      <label class="field">Launch command<input required value=${launch} onInput=${(e: Event) => setLaunch((e.currentTarget as HTMLInputElement).value)} /></label>
      <label class="field">Allowed subagents<input type="number" min="1" value=${subagents} onInput=${(e: Event) => setSubagents((e.currentTarget as HTMLInputElement).value)} /></label>
      <h3>Subscription and estimate</h3>
      <div class="staffing-sketch-row">
        <label class="field">Provider<input required value=${provider} onInput=${(e: Event) => setProvider((e.currentTarget as HTMLInputElement).value)} /></label>
        <label class="field">Account<input value=${account} onInput=${(e: Event) => setAccount((e.currentTarget as HTMLInputElement).value)} /></label>
        <label class="field">Plan<input value=${plan} onInput=${(e: Event) => setPlan((e.currentTarget as HTMLInputElement).value)} /></label>
      </div>
      <label class="field">Usage window in minutes<input type="number" min="1" value=${window} onInput=${(e: Event) => setWindow((e.currentTarget as HTMLInputElement).value)} /></label>
      <div class="staffing-sketch-row">
        <label class="field">Estimated share (%)<input type="number" min="0" step="any" value=${estimate} onInput=${(e: Event) => setEstimate((e.currentTarget as HTMLInputElement).value)} placeholder="No estimate" /></label>
        <label class="field">Estimate basis<input value=${why} onInput=${(e: Event) => setWhy((e.currentTarget as HTMLInputElement).value)} placeholder="Required when estimated" /></label>
      </div>
      <p>Opening roles: Host · Pipeline. The opening event staffs the Host only; Pipeline appears as unstaffed until a host-prepared staffing proposal is accepted.</p>
      <button class="btn primary" disabled=${busy || !ownerReady}>${busy ? 'Opening…' : 'Open project'}</button>
      ${failure ? html`<p role="alert">${failure}</p>` : null}
    </form>
  </section>`
}

export { renderOnboarding as OnboardingView }
