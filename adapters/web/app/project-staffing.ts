import { html } from 'htm/preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import type { ComponentChildren } from 'preact'
import {
  ProposalKey, ProposalValue, Rationale, StaffKey, SubscriptionKey, rolesOf, validateStaffing,
  type Of, type Project, type RoleKey, type StaffingPlan as ProjectStaffing,
  type Submission, type Subscription,
} from '../../../core/schema/project.ts'
import { estimateWords } from '../../../core/derived/project/usage.ts'
import type { ProposalReply } from './project-api.ts'

const decodeValue = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })
// B51: nobody other than the owner can access the project, so a Human staffing entry is the
// owner. The editor shows the owner's name and never lets a second person be added.
export const humanStaffingName = (project: Project): string => project.owner.name
export const humanKindAllowed = (
  staffKeys: readonly Of<typeof StaffKey>[],
  kindOf: (key: Of<typeof StaffKey>) => 'Staff' | 'Human',
  key: Of<typeof StaffKey>,
): boolean => !staffKeys.some((other) => other !== key && kindOf(other) === 'Human')
const subscriptionWords = (subscription: Subscription) =>
  `${subscription.provider} ${subscription.plan} · ${subscription.account}`
const windowWords = (subscription: Subscription) =>
  `${subscription.usageWindow} min window · ${subscription.sessions._tag === 'Limited'
    ? `${subscription.sessions.max} sessions` : 'Unlimited sessions'}`

// The staffing arrangement as Nanda's sketch: every project role once on the left, the staff
// card that serves it on the right, the allowed subagents and the subscription's estimate.
// The plan is the domain's plan (an accepted version or the opening), never a page copy.
function StaffingView({ plan, project }: {
  readonly plan: ProjectStaffing
  readonly project: Project
}): ReturnType<typeof html> {
  const staff = [...plan.staff.values()]
  const pairs = staff.map((member) => ({
    staff: member,
    roles: rolesOf(project).filter((role) => member.roles.includes(role.key)),
  }))
  const unassigned = rolesOf(project).filter((role) => !staff.some((member) => member.roles.includes(role.key)))
  const graph = useRef<HTMLDivElement>(null)
  const [marker] = useState(() => 'staffing-arrow-' + crypto.randomUUID())
  const [arrows, setArrows] = useState<ReadonlyArray<{
    readonly role: string
    readonly d: string
    readonly x: number
    readonly y: number
    readonly person: boolean
  }>>([])
  // The old staffing graph measured each role box and its staff card and drew a curve through
  // the reserved gap. The measurement is the same; the only route the new domain has for a
  // role is its staff, so every curve says "as subagent" (no program/persistent flag exists).
  useLayoutEffect(() => {
    const element = graph.current
    if (!element) return
    const measure = () => {
      const frame = element.getBoundingClientRect()
      if (!frame.width) return
      const owners = new Map<string, string>()
      for (const member of plan.staff.values())
        for (const key of member.roles) owners.set(key, member.key)
      const boxes = new Map([...element.querySelectorAll<HTMLElement>('[data-staff-role]')]
        .flatMap((box) => box.dataset.staffRole === undefined ? [] : [[box.dataset.staffRole, box.getBoundingClientRect()] as const]))
      const cards = new Map([...element.querySelectorAll<HTMLElement>('[data-staff-card]')]
        .flatMap((card) => card.dataset.staffCard === undefined ? [] : [[card.dataset.staffCard, card.getBoundingClientRect()] as const]))
      const next: Array<{ role: string; d: string; x: number; y: number; person: boolean }> = []
      for (const [role, start] of boxes) {
        const staffKey = owners.get(role)
        if (staffKey === undefined) continue
        const end = cards.get(staffKey)
        if (!end || start.right >= end.left) continue
        const x1 = start.right - frame.left
        const y1 = start.top + start.height / 2 - frame.top
        const x2 = end.left - frame.left - 5
        const y2 = Math.min(end.bottom - 16, Math.max(end.top + 16, start.top + start.height / 2)) - frame.top
        const mid = (x1 + x2) / 2
        const member = [...plan.staff.entries()].find(([key]) => key === staffKey)?.[1]
        next.push({ role, person: member?._tag === 'Human', x: mid, y: (y1 + y2) / 2,
          d: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}` })
      }
      setArrows(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    for (const box of element.querySelectorAll('[data-staff-role], [data-staff-card]')) observer.observe(box)
    return () => observer.disconnect()
  }, [plan])
  return html`<section aria-label="Staffing arrangement">
    <style>${`
      .staffing-card .kv { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr); gap: 2px 10px; align-items: baseline; }
      .staffing-card .kv .k { width: auto; }
      .staffing-card .kv .v { white-space: normal; overflow-wrap: anywhere; font-family: inherit; font-size: 13px; }
    `}</style>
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
    <div class="staffing-graph" ref=${graph}>
      <svg class="staffing-arrows" aria-hidden="true">
        <defs><marker id=${marker} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M 0 0 L 8 4 L 0 8 z" fill="currentColor" />
        </marker></defs>
        ${arrows.map(({ role, d, x, y, person }) => html`<g key=${role}>
          <path data-arrow-role=${role} d=${d} fill="none" stroke="currentColor" stroke-width="1.5"
            marker-end=${`url(#${marker})`} />
          <text data-arrow-label=${role} x=${x} y=${y - 6} text-anchor="middle">${person ? 'as person' : 'as subagent'}</text>
        </g>`)}
      </svg>
      ${pairs.map(({ staff: member, roles }) => html`<div class="staffing-pair" key=${member.key}>
        <div class="staffing-roles">
          ${roles.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          </div>`)}
        </div>
        <article class="staffing-card" data-staff-card=${member.key} aria-label=${`Staff ${member.name}`}>
          <div class="staffing-card-head"><h3>${member.name}</h3><span class="muted">${member.key}</span></div>
          ${member._tag === 'Human' ? html`
            <div class="kv"><span class="k">Kind</span><span class="v">Human</span></div>
            <p class="muted">A person serves a workflow role; no model, launch, subagents or subscription runs for it.</p>`
          : html`
            <div class="kv"><span class="k">Model</span><span class="v">${member.model}</span></div>
            <div class="kv"><span class="k">Launch</span><span class="v"><code>${member.launch}</code></span></div>
            <div class="kv"><span class="k">Allowed subagents</span><span class="v">${member.subagents}</span></div>
            ${plan.subscriptions.get(member.subscription.key) === undefined
              ? html`<p class="muted">The plan has no subscription for this staff.</p>`
              : html`<div class="kv"><span class="k">Subscription</span>
                  <span class="v">${subscriptionWords(plan.subscriptions.get(member.subscription.key)!)}</span></div>
                <div class="kv"><span class="k">Estimate</span>
                  <span class="v">${estimateWords(plan.subscriptions.get(member.subscription.key)!.estimate)}</span></div>`}`}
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
export const staffingView = (props: Parameters<typeof StaffingView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffingView} ...${props} key=${key} />`

const text = (data: FormData, name: string): string => {
  const value = data.get(name)
  return typeof value === 'string' ? value.trim() : ''
}
const count = (data: FormData, name: string): number => Number(text(data, name))

// A select whose starting value is set once. Adding a subscription or a staff re-renders the
// form; a controlled `value` would reset every other choice the owner already made.
function InitialSelect({ name, value, required = false, children }: {
  readonly name: string
  readonly value: string
  readonly required?: boolean
  readonly children: ComponentChildren
}) {
  const ref = useRef<HTMLSelectElement>(null)
  useLayoutEffect(() => {
    if (ref.current && ref.current.dataset.initial === undefined) {
      ref.current.value = value
      ref.current.dataset.initial = 'yes'
    }
  }, [value])
  return html`<select ref=${ref} name=${name} required=${required}>${children}</select>`
}
export const initialSelect = (props: Parameters<typeof InitialSelect>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${InitialSelect} ...${props} key=${key} />`

// The owner edits the arrangement and sends it as a Staffing proposal. Without a draft it opens
// (Anyone) and submits (the Proposer) in two moves; a draft the host sent back is submitted on
// its own key, so editing it cannot leave the old draft beside a second proposal. Every field is
// decode-checked with the domain's ProposalValue and the plan is checked with validateStaffing.
function StaffingEditor({ project, plan, draftKey, submit, onClose }: {
  readonly project: Project
  readonly plan: ProjectStaffing
  readonly draftKey: Of<typeof ProposalKey> | undefined
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly onClose: () => void
}): ReturnType<typeof html> {
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [extraStaff, setExtraStaff] = useState<readonly Of<typeof StaffKey>[]>([])
  const [extraSubscriptions, setExtraSubscriptions] = useState<readonly Of<typeof SubscriptionKey>[]>([])
  const [kinds, setKinds] = useState<Readonly<Record<string, 'Staff' | 'Human'>>>(() => Object.fromEntries(
    [...plan.staff.entries()].map(([key, member]) => [key, member._tag])))
  const staff = [...plan.staff.values()]
  const staffKeys = [...plan.staff.keys(), ...extraStaff]
  const subscriptionKeys = [...plan.subscriptions.keys(), ...extraSubscriptions]
  const kindOf = (key: Of<typeof StaffKey>): 'Staff' | 'Human' => {
    const member = plan.staff.get(key)
    return kinds[key] ?? (member?._tag === 'Human' ? 'Human' : 'Staff')
  }
  const nextKey = (prefix: string, existing: readonly string[]): string => {
    let index = 1
    while (existing.includes(prefix + index)) index++
    return prefix + index
  }
  const nameOf = (key: Of<typeof StaffKey>) => plan.staff.get(key)?.name ?? 'New staff'
  const currentStaff = (key: Of<typeof RoleKey>) => staff.find((member) => member.roles.includes(key))?.key ?? ''
  const subscriptionOf = (key: Of<typeof StaffKey>) => {
    const member = plan.staff.get(key)
    return member?._tag === 'Staff' ? member.subscription.key : subscriptionKeys[0] ?? ''
  }
  const send = async (event: SubmitEvent) => {
    event.preventDefault()
    const element = event.currentTarget
    if (!(element instanceof HTMLFormElement) || busy) return
    const data = new FormData(element)
    const memberKind = (key: Of<typeof StaffKey>): 'Staff' | 'Human' => {
      const value = text(data, `staff~${key}~kind`)
      return value === 'Human' ? 'Human' : 'Staff'
    }
    const missing = staffKeys.find((key) =>
      !text(data, `staff~${key}~name`) ||
      (memberKind(key) === 'Staff' && ['model', 'launch'].some((field) => !text(data, `staff~${key}~${field}`))))
    if (missing !== undefined) {
      setFailure('Name every member; an AI staff also needs its model and launch template.')
      return
    }
    const existingWhy = (key: Of<typeof StaffKey>) => {
      const member = plan.staff.get(key)
      return member?._tag === 'Staff' ? member.why : Rationale.make('Runs the roles this plan assigns.')
    }
    const candidate = {
      _tag: 'Staffing',
      staff: staffKeys.map((key) => {
        const roles = rolesOf(project).filter((role) => text(data, `role~${role.key}`) === key).map((role) => role.key)
        if (memberKind(key) === 'Human')
          return { _tag: 'Human', key, name: humanStaffingName(project), roles }
        return {
          _tag: 'Staff', key,
          name: text(data, `staff~${key}~name`),
          model: text(data, `staff~${key}~model`),
          launch: text(data, `staff~${key}~launch`),
          subagents: count(data, `staff~${key}~subagents`),
          roles,
          subscription: { key: text(data, `staff~${key}~subscription`) },
          why: existingWhy(key),
        }
      }),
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
    const key = draftKey ?? ProposalKey.make('proposal:' + crypto.randomUUID())
    setBusy(true)
    try {
      if (draftKey !== undefined) {
        const sent = await submit({ read: project.read, line: 'Proposal', key: draftKey, move: 'submit', input: { value } })
        if (Result.isFailure(sent)) { setFailure(sent.failure.why); return }
        onClose()
        return
      }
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
            SubscriptionKey.make(nextKey('subscription:new-', subscriptionKeys))])}>
          Add subscription</button></div>
      ${subscriptionKeys.map((key) => {
        const existing = plan.subscriptions.get(key)
        return html`<fieldset class="staffing-cost-row" key=${key}>
          <legend>${key}</legend>
          <label class="field">Provider
            ${initialSelect({ name: `subscription~${key}~provider`, value: existing?.provider ?? 'Claude',
              children: html`<option>Claude</option><option>ChatGPT</option><option>local</option>` })}
          </label>
          <label class="field">Account<input name=${`subscription~${key}~account`} defaultValue=${existing?.account ?? ''} required /></label>
          <label class="field">Plan<input name=${`subscription~${key}~plan`} defaultValue=${existing?.plan ?? ''} required /></label>
          <label class="field">Usage window (minutes)
            <input type="number" min="1" name=${`subscription~${key}~window`} defaultValue=${existing?.usageWindow ?? 300} required /></label>
          <label class="field">Sessions
            ${initialSelect({ name: `subscription~${key}~sessions`, value: existing?.sessions._tag ?? 'Unlimited',
              children: html`<option>Unlimited</option><option>Limited</option>` })}
          </label>
          <label class="field">Session limit
            <input type="number" min="1" name=${`subscription~${key}~max`}
              defaultValue=${existing?.sessions._tag === 'Limited' ? existing.sessions.max : 1} /></label>
          <label class="field">Estimate
            ${initialSelect({ name: `subscription~${key}~estimate`, value: existing?.estimate._tag ?? 'NoEstimate',
              children: html`<option value="NoEstimate">No estimate</option><option value="Estimated">Estimated</option>` })}
          </label>
          <label class="field">Estimated share of the window (%)
            <input type="number" min="0" step="0.1" name=${`subscription~${key}~share`}
              defaultValue=${existing?.estimate._tag === 'Estimated' ? Math.round(existing.estimate.share * 1000) / 10 : 0} /></label>
          <label class="field">Why this estimate
            <input name=${`subscription~${key}~why`}
              defaultValue=${existing?.estimate._tag === 'Estimated' ? existing.estimate.why : ''} /></label>
        </fieldset>`
      })}
    </section>
    <section aria-label="Roles">
      <h2 class="col-title">Roles</h2>
      <div class="staffing-roles">
        ${rolesOf(project).map((role) => html`<div class="staffing-role-box" key=${role.key}>
          <strong>${role.name}</strong><span class="muted">${role._tag}</span>
          <label><span>Staff</span>
            ${initialSelect({ name: `role~${role.key}`, value: currentStaff(role.key), required: true,
              children: html`<option value="" disabled>Choose a staff</option>
                ${staffKeys.map((key) => html`<option key=${key} value=${key}>${nameOf(key)}</option>`)}` })}
          </label>
        </div>`)}
      </div>
    </section>
    <section aria-label="Staff">
      <div class="review-heading"><h2 class="col-title">Staff</h2>
        <button type="button" class="btn" disabled=${busy}
          onClick=${() => setExtraStaff([...extraStaff,
            StaffKey.make(nextKey('staff:new-', staffKeys))])}>New staff</button></div>
      <div class="staff-grid">
        ${staffKeys.map((key) => {
          const existing = plan.staff.get(key)
          return html`<article class="staffing-card" key=${key} aria-label=${`Staff ${nameOf(key)}`}>
            <div class="staffing-card-head"><h3>${nameOf(key)}</h3><span class="muted">${key}</span></div>
            <label class="field">Kind
              <select name=${`staff~${key}~kind`} value=${kindOf(key)}
                onChange=${(event: Event) => setKinds({ ...kinds, [key]: (event.currentTarget as HTMLSelectElement).value === 'Human' ? 'Human' : 'Staff' })}>
                <option value="Staff">AI staff</option>
                <option value="Human" disabled=${!humanKindAllowed(staffKeys, kindOf, key)}>Human</option>
              </select></label>
            ${kindOf(key) === 'Human'
              ? html`<label class="field">Name<input name=${`staff~${key}~name`} value=${humanStaffingName(project)} readOnly /></label>`
              : html`<label class="field">Name<input name=${`staff~${key}~name`} defaultValue=${existing?.name ?? ''} required /></label>`}
            ${kindOf(key) === 'Human' ? html`<p class="muted">A person serves a workflow role with a name and roles; no model, launch, subagents or subscription runs for it.</p>` : html`
            <label class="field">Model<input name=${`staff~${key}~model`} defaultValue=${existing?._tag === 'Staff' ? existing.model : ''} required /></label>
            <label class="field">Launch template<input class="staffing-launch" name=${`staff~${key}~launch`}
              defaultValue=${existing?._tag === 'Staff' ? existing.launch : ''} placeholder="Command with {session}" required /></label>
            <label class="field">Allowed subagents
              <input type="number" min="0" name=${`staff~${key}~subagents`} defaultValue=${existing?._tag === 'Staff' ? existing.subagents : 0} required /></label>
            <label class="field">Subscription
              ${initialSelect({ name: `staff~${key}~subscription`, value: subscriptionOf(key), required: true,
                children: html`${subscriptionKeys.map((entry) => html`<option key=${entry} value=${entry}>${entry}</option>`)}` })}
            </label>`}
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
export const staffingEditor = (props: Parameters<typeof StaffingEditor>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffingEditor} ...${props} key=${key} />`
