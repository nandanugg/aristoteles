import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import {
  ProposalKey, ProposalValue, Rationale, rolesOf, validateStaffing,
  type Of, type Project, type RoleKey, type StaffKey, type StaffingPlan as ProjectStaffing,
  type Submission, type Subscription, type SubscriptionKey,
} from '../../../core/schema/project.ts'
import { estimateWords } from '../../../core/derived/project/usage.ts'
import type { ProposalReply } from './project-api.ts'

const decodeValue = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })
const subscriptionWords = (subscription: Subscription) =>
  `${subscription.provider} ${subscription.plan} · ${subscription.account}`
const windowWords = (subscription: Subscription) =>
  `${subscription.usageWindow} min window · ${subscription.sessions._tag === 'Limited'
    ? `${subscription.sessions.max} sessions` : 'Unlimited sessions'}`

// The staffing arrangement as Nanda's sketch: every project role once on the left, the staff
// card that serves it on the right, the allowed subagents and the subscription's estimate.
// The plan is the domain's plan (an accepted version or the opening), never a page copy.
export function StaffingView({ plan, project }: {
  readonly plan: ProjectStaffing
  readonly project: Project
}): ReturnType<typeof html> {
  const staff = [...plan.staff.values()]
  const pairs = staff.map((member) => ({
    staff: member,
    roles: rolesOf(project).filter((role) => member.roles.includes(role.key)),
  }))
  const unassigned = rolesOf(project).filter((role) => !staff.some((member) => member.roles.includes(role.key)))
  return html`<section aria-label="Staffing arrangement">
    <section class="staffing-cost" aria-label="Subscriptions">
      <div class="staffing-cost-head"><h3>Subscriptions</h3>
        <span class="muted">${plan.subscriptions.size} in this plan</span></div>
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
              <small>${estimateWords(subscription.estimate)}</small>
            </div>` : html`<small class="muted">No estimate</small>`}
          <small class="muted">${windowWords(subscription)}</small>
        </div>`)}
    </section>
    <div class="staffing-graph">
      ${pairs.map(({ staff: member, roles }) => html`<div class="staffing-pair" key=${member.key}>
        <div class="staffing-roles">
          ${roles.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          </div>`)}
        </div>
        <article class="staffing-card" data-staff-card=${member.key} aria-label=${`Staff ${member.name}`}>
          <div class="staffing-card-head"><h3>${member.name}</h3><span class="muted">${member.key}</span></div>
          <div class="kv"><span class="k">Model</span><span class="v">${member.model}</span></div>
          <div class="kv"><span class="k">Launch</span><span class="v"><code>${member.launch}</code></span></div>
          <div class="kv"><span class="k">Allowed subagents</span><span class="v">${member.subagents}</span></div>
          ${plan.subscriptions.get(member.subscription.key) === undefined
            ? html`<p class="muted">The plan has no subscription for this staff.</p>`
            : html`<div class="kv"><span class="k">Subscription</span>
                <span class="v">${subscriptionWords(plan.subscriptions.get(member.subscription.key)!)}</span></div>
              <div class="kv"><span class="k">Estimate</span>
                <span class="v">${estimateWords(plan.subscriptions.get(member.subscription.key)!.estimate)}</span></div>`}
          <ul class="staffing-card-roles" aria-label="Assigned roles">
            ${roles.map((role) => html`<li key=${role.key}>${role.name}</li>`)}
          </ul>
        </article>
      </div>`)}
      ${unassigned.length ? html`<div class="staffing-pair">
        <div class="staffing-roles">
          ${unassigned.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          </div>`)}
        </div>
        <article class="staffing-card" aria-label="Unassigned roles">
          <div class="staffing-card-head"><h3>No staff yet</h3></div>
          <p class="muted">Assign every role to a staff before the host reviews this plan.</p>
        </article>
      </div>` : null}
    </div>
  </section>`
}

const text = (data: FormData, name: string): string => {
  const value = data.get(name)
  return typeof value === 'string' ? value.trim() : ''
}
const count = (data: FormData, name: string): number => Number(text(data, name))

// The owner edits the arrangement and sends it as a Staffing proposal: open (Anyone), then
// submit (the Proposer), then the host reviews it. Every field is decode-checked with the
// domain's ProposalValue and the plan is checked with the domain's own validateStaffing.
export function StaffingEditor({ project, plan, submit, onClose }: {
  readonly project: Project
  readonly plan: ProjectStaffing
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly onClose: () => void
}): ReturnType<typeof html> {
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [extraStaff, setExtraStaff] = useState<readonly Of<typeof StaffKey>[]>([])
  const [extraSubscriptions, setExtraSubscriptions] = useState<readonly Of<typeof SubscriptionKey>[]>([])
  const staff = [...plan.staff.values()]
  const staffKeys = [...plan.staff.keys(), ...extraStaff]
  const subscriptionKeys = [...plan.subscriptions.keys(), ...extraSubscriptions]
  const nextKey = (prefix: string, existing: readonly string[]): string => {
    let index = 1
    while (existing.includes(prefix + index)) index++
    return prefix + index
  }
  const nameOf = (key: Of<typeof StaffKey>) => plan.staff.get(key)?.name ?? 'New staff'
  const currentStaff = (key: Of<typeof RoleKey>) => staff.find((member) => member.roles.includes(key))?.key ?? ''
  const subscriptionOf = (key: Of<typeof StaffKey>) => plan.staff.get(key)?.subscription.key ?? subscriptionKeys[0] ?? ''
  const send = async (event: SubmitEvent) => {
    event.preventDefault()
    const element = event.currentTarget
    if (!(element instanceof HTMLFormElement) || busy) return
    const data = new FormData(element)
    const missing = staffKeys.find((key) =>
      ['name', 'model', 'launch'].some((field) => !text(data, `staff~${key}~${field}`)))
    if (missing !== undefined) {
      setFailure('Name every staff, its model and its launch template.')
      return
    }
    const unassigned = rolesOf(project).filter((role) =>
      !staffKeys.includes(text(data, `role~${role.key}`) as Of<typeof StaffKey>))
    if (unassigned.length) {
      setFailure(`Assign every role once. Still unassigned: ${unassigned.map((role) => role.name).join(', ')}.`)
      return
    }
    const idle = staffKeys.filter((key) =>
      !rolesOf(project).some((role) => text(data, `role~${role.key}`) === key))
    if (idle.length) {
      setFailure(`Give every staff at least one role: ${idle.map(nameOf).join(', ')}.`)
      return
    }
    const candidate = {
      _tag: 'Staffing',
      staff: staffKeys.map((key) => ({
        _tag: 'Staff', key,
        name: text(data, `staff~${key}~name`),
        model: text(data, `staff~${key}~model`),
        launch: text(data, `staff~${key}~launch`),
        subagents: count(data, `staff~${key}~subagents`),
        roles: rolesOf(project).filter((role) => text(data, `role~${role.key}`) === key).map((role) => role.key),
        subscription: { key: text(data, `staff~${key}~subscription`) },
        why: plan.staff.get(key)?.why ?? Rationale.make('Runs the roles this plan assigns.'),
      })),
      subscriptions: subscriptionKeys.map((key) => ({
        key,
        provider: text(data, `subscription~${key}~provider`),
        account: text(data, `subscription~${key}~account`),
        plan: text(data, `subscription~${key}~plan`),
        usageWindow: count(data, `subscription~${key}~window`),
        sessions: text(data, `subscription~${key}~sessions`) === 'Limited'
          ? { _tag: 'Limited' as const, max: count(data, `subscription~${key}~max`) }
          : { _tag: 'Unlimited' as const },
        estimate: text(data, `subscription~${key}~estimate`) === 'Estimated'
          ? {
              _tag: 'Estimated' as const,
              share: count(data, `subscription~${key}~share`) / 100,
              why: text(data, `subscription~${key}~why`),
            }
          : { _tag: 'NoEstimate' as const },
      })),
    }
    const decoded = decodeValue(candidate)
    if (Result.isFailure(decoded)) {
      setFailure('The plan is not a checked staffing plan yet. Fill every field and keep one subscription per staff.')
      return
    }
    const value = decoded.success
    if (value._tag !== 'Staffing') {
      setFailure('The plan is not a staffing plan.')
      return
    }
    const checked = validateStaffing(project, value, 'submit')
    if (Result.isFailure(checked)) {
      setFailure(checked.failure.why)
      return
    }
    const key = ProposalKey.make('proposal:' + crypto.randomUUID())
    setBusy(true)
    try {
      const opened = await submit({ read: project.read, line: 'Proposal', key, move: 'open',
        input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
      if (Result.isFailure(opened)) {
        setFailure(opened.failure.why)
        return
      }
      const sent = await submit({ read: opened.success.read, line: 'Proposal', key, move: 'submit', input: { value } })
      if (Result.isFailure(sent)) {
        setFailure(sent.failure.why)
        return
      }
      onClose()
    } finally { setBusy(false) }
  }
  return html`<form class="staffing-stage review-stage" aria-label="Edit the staffing arrangement" onSubmit=${send}>
    <header class="review-heading"><div><h2>Edit the staffing</h2>
      <p>Every project role once, the staff that serves it, its subscription and its estimate.</p></div>
      <button type="button" class="btn" onClick=${onClose}>Cancel</button></header>
    <section class="staffing-cost" aria-label="Subscriptions">
      <div class="staffing-cost-head"><h3>Subscriptions</h3>
        <button type="button" class="btn" disabled=${busy}
          onClick=${() => setExtraSubscriptions([...extraSubscriptions,
            nextKey('subscription:new-', subscriptionKeys) as Of<typeof SubscriptionKey>])}>
          Add subscription</button></div>
      ${subscriptionKeys.map((key) => {
        const existing = plan.subscriptions.get(key)
        return html`<fieldset class="staffing-cost-row" key=${key}>
          <legend>${key}</legend>
          <label class="field">Provider
            <select name=${`subscription~${key}~provider`} value=${existing?.provider ?? 'Claude'}>
              <option>Claude</option><option>ChatGPT</option><option>local</option>
            </select></label>
          <label class="field">Account<input name=${`subscription~${key}~account`} value=${existing?.account ?? ''} required /></label>
          <label class="field">Plan<input name=${`subscription~${key}~plan`} value=${existing?.plan ?? ''} required /></label>
          <label class="field">Usage window (minutes)
            <input type="number" min="1" name=${`subscription~${key}~window`} value=${existing?.usageWindow ?? 300} required /></label>
          <label class="field">Sessions
            <select name=${`subscription~${key}~sessions`} value=${existing?.sessions._tag ?? 'Unlimited'}>
              <option>Unlimited</option><option>Limited</option>
            </select></label>
          <label class="field">Session limit
            <input type="number" min="1" name=${`subscription~${key}~max`}
              value=${existing?.sessions._tag === 'Limited' ? existing.sessions.max : 1} /></label>
          <label class="field">Estimate
            <select name=${`subscription~${key}~estimate`} value=${existing?.estimate._tag ?? 'NoEstimate'}>
              <option value="NoEstimate">No estimate</option><option value="Estimated">Estimated</option>
            </select></label>
          <label class="field">Estimated share of the window (%)
            <input type="number" min="0" step="0.1" name=${`subscription~${key}~share`}
              value=${existing?.estimate._tag === 'Estimated' ? Math.round(existing.estimate.share * 1000) / 10 : 0} /></label>
          <label class="field">Why this estimate
            <input name=${`subscription~${key}~why`}
              value=${existing?.estimate._tag === 'Estimated' ? existing.estimate.why : ''} /></label>
        </fieldset>`
      })}
    </section>
    <section aria-label="Roles">
      <h2 class="col-title">Roles</h2>
      <div class="staffing-roles">
        ${rolesOf(project).map((role) => html`<div class="staffing-role-box" key=${role.key}>
          <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          <label><span>Staff</span>
            <select name=${`role~${role.key}`} value=${currentStaff(role.key)} required>
              <option value="" disabled>Choose a staff</option>
              ${staffKeys.map((key) => html`<option key=${key} value=${key}>${nameOf(key)}</option>`)}
            </select></label>
        </div>`)}
      </div>
    </section>
    <section aria-label="Staff">
      <div class="review-heading"><h2 class="col-title">Staff</h2>
        <button type="button" class="btn" disabled=${busy}
          onClick=${() => setExtraStaff([...extraStaff,
            nextKey('staff:new-', staffKeys) as Of<typeof StaffKey>])}>New staff</button></div>
      <div class="staff-grid">
        ${staffKeys.map((key) => {
          const existing = plan.staff.get(key)
          return html`<article class="staffing-card" key=${key} aria-label=${`Staff ${nameOf(key)}`}>
            <div class="staffing-card-head"><h3>${nameOf(key)}</h3><span class="muted">${key}</span></div>
            <label class="field">Name<input name=${`staff~${key}~name`} value=${existing?.name ?? ''} required /></label>
            <label class="field">Model<input name=${`staff~${key}~model`} value=${existing?.model ?? ''} required /></label>
            <label class="field">Launch template<input class="staffing-launch" name=${`staff~${key}~launch`}
              value=${existing?.launch ?? ''} placeholder="Command with {session}" required /></label>
            <label class="field">Allowed subagents
              <input type="number" min="0" name=${`staff~${key}~subagents`} value=${existing?.subagents ?? 0} required /></label>
            <label class="field">Subscription
              <select name=${`staff~${key}~subscription`} value=${subscriptionOf(key)} required>
                ${subscriptionKeys.map((entry) => html`<option key=${entry} value=${entry}>${entry}</option>`)}
              </select></label>
            <ul class="staffing-card-roles" aria-label="Assigned roles">
              ${rolesOf(project).filter((role) => existing !== undefined && existing.roles.includes(role.key)).map((role) =>
                html`<li key=${role.key}>${role.name}</li>`)}
            </ul>
          </article>`
        })}
      </div>
    </section>
    <div class="review-footer">
      ${failure ? html`<p role="alert">${failure}</p>` : html`<span class="muted">The host reviews the plan before anything changes.</span>`}
      <button class="btn primary" disabled=${busy}>Send the staffing for review</button>
    </div>
  </form>`
}
