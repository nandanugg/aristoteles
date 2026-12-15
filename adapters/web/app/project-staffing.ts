import { html } from 'htm/preact'
import { useEffect, useId, useRef, useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import {
  AccountName, Brief, LaunchText, ModelName, Name, PlanName, Rationale, RoleKey, StaffKey,
  SubagentCount, SubscriptionKey, WindowMinutes, rolesOf, validateStaffing,
  StaffingPlan as ProjectStaffingSchema, type Of, type Project, type Staff, type StaffingPlan as ProjectStaffing,
  type Subscription,
} from '../../../core/schema/project.ts'
import { modal } from './modal.ts'
import { roleKindWords } from './model.ts'

const subscriptionWords = (subscription: Subscription) =>
  `${subscription.plan} · ${subscription.account}`

// The staffing arrangement as Nanda's sketch: every project role once on the left, the staff
// card that serves it on the right, the allowed subagents and the subscription's cost. With
// `onSend` the old controls edit a draft plan and send it as a Staffing proposal; without it
// the same view is read-only for a proposal card.
function StaffingView({ plan, project, onSend }: {
  readonly plan: ProjectStaffing
  readonly project: Project
  readonly onSend?: (plan: ProjectStaffing) => Promise<string | null>
}): ReturnType<typeof html> {
  const [draft, setDraft] = useState<ProjectStaffing>(plan)
  const [extra, setExtra] = useState<readonly Omit<Staff, 'roles'>[]>([])
  const signature = JSON.stringify(Schema.encodeSync(ProjectStaffingSchema)(plan))
  useEffect(() => { setDraft(plan) }, [signature])
  const [removing, setRemoving] = useState<{ readonly key: Of<typeof StaffKey>; readonly name: Of<typeof Name> } | null>(null)
  const [subscriptionForm, setSubscriptionForm] = useState(false)
  const [planName, setPlanName] = useState('')
  const [failure, setFailure] = useState<string | null>(null)
  const [sending, setSending] = useState(false)
  const roles = rolesOf(project)
  const staff = [...draft.staff.values(), ...extra]
  const pairs = [
    ...[...draft.staff.values()].map((member) => ({ staff: member,
      roles: roles.filter((role) => member.roles.includes(role.key)) })),
    ...extra.map((member) => ({ staff: member, roles: [] as const })),
  ]
  const unassigned = roles.filter((role) => ![...draft.staff.values()].some((member) => member.roles.includes(role.key)))
  const graph = useRef<HTMLDivElement>(null)
  const marker = useId()
  const [arrows, setArrows] = useState<ReadonlyArray<{
    readonly role: string
    readonly d: string
  }>>([])
  const editable = onSend !== undefined
  const windowText = (subscription: Subscription) => subscription.usageWindow === 300
    ? '5-hour window' : `${subscription.usageWindow}-minute window`
  const estimateLine = (subscription: Subscription) => subscription.estimate._tag === 'Estimated'
    ? `${(subscription.estimate.share * 100).toLocaleString(undefined, { maximumFractionDigits: 2 })}% of one ${windowText(subscription)} · ${subscription.estimate.why}`
    : 'No estimate'
  const change = (next: ProjectStaffing) => setDraft(next)
  const nextBrief = (value: string): Staff['brief'] => {
    const text = value.trim()
    return text.length === 0 ? { _tag: 'None' } : { _tag: 'Present', text: Brief.make(text) }
  }
  const editStaff = (key: Of<typeof StaffKey>, patch: Partial<Pick<Staff, 'name' | 'model' | 'launch' | 'brief' | 'subagents' | 'subscription'>>) => {
    if (draft.staff.has(key)) {
      change({ ...draft, staff: new Map(draft.staff).set(key, { ...draft.staff.get(key)!, ...patch }) })
      return
    }
    setExtra(extra.map((member) => member.key === key ? { ...member, ...patch } : member))
  }
  const withSubagentRoles = (
    subagents: Extract<Staff['subagents'], { readonly _tag: 'Present' }>,
    roles: readonly Of<typeof RoleKey>[],
  ): Staff['subagents'] => roles.length === 0 ? { _tag: 'None' } : { ...subagents,
    roles: Schema.decodeUnknownSync(Schema.NonEmptyArray(RoleKey))([...new Set(roles)]) }
  // Keep a staff's subagent roles a subset of its own roles when a role moves away.
  const withRoles = (member: Staff, roles: readonly Of<typeof RoleKey>[]): Staff => {
    const checked = Schema.decodeUnknownSync(Schema.NonEmptyArray(RoleKey))(roles)
    return member.subagents._tag === 'Present'
      ? { ...member, roles: checked, subagents: withSubagentRoles(member.subagents,
          member.subagents.roles.filter((key) => checked.includes(key))) }
      : { ...member, roles: checked }
  }
  const moveRole = (roleKey: Of<typeof RoleKey>, staffKey: Of<typeof StaffKey>) => {
    const source = [...draft.staff.values()].find((member) => member.roles.includes(roleKey))
    if (!source || source.roles.length < 2) return
    const next = new Map(draft.staff)
    next.set(source.key, withRoles(source, source.roles.filter((role) => role !== roleKey)))
    const member = next.get(staffKey)
    if (member) {
      next.set(staffKey, withRoles(member, [...member.roles, roleKey]))
    } else {
      const drafted = extra.find((member) => member.key === staffKey)
      if (!drafted) return
      const checked = Schema.decodeUnknownSync(Schema.NonEmptyArray(RoleKey))([roleKey])
      next.set(staffKey, drafted.subagents._tag === 'Present'
        ? { ...drafted, roles: checked, subagents: withSubagentRoles(drafted.subagents,
            drafted.subagents.roles.filter((key) => checked.includes(key))) }
        : { ...drafted, roles: checked })
      setExtra(extra.filter((member) => member.key !== staffKey))
    }
    change({ ...draft, staff: next })
  }
  const subagentCount = (member: Pick<Staff, 'subagents'>): number =>
    member.subagents._tag === 'Present' ? Number(member.subagents.count) : 0
  const changeSubagents = (member: Staff | Omit<Staff, 'roles'>, count: number) => {
    if (count <= 0) {
      editStaff(member.key, { subagents: { _tag: 'None' } })
      return
    }
    const current = member.subagents
    if (current._tag === 'Present') {
      editStaff(member.key, { subagents: { ...current, count: SubagentCount.make(count) } })
      return
    }
    const memberRoles = draft.staff.get(member.key)?.roles ?? []
    if (memberRoles.length === 0) return
    editStaff(member.key, { subagents: {
      _tag: 'Present', count: SubagentCount.make(count), model: member.model,
      roles: Schema.decodeUnknownSync(Schema.NonEmptyArray(RoleKey))([...memberRoles]),
    } })
  }
  const addStaff = () => {
    const template = staff[0]
    if (!template) return
    let index = 1
    while (draft.staff.has(StaffKey.make('staff:new-' + index))) index++
    const key = StaffKey.make('staff:new-' + index)
    // A new staff starts with no roles; it becomes part of the plan when a role moves to it.
    const member = { _tag: 'Staff' as const, key, name: Name.make('Staff ' + index),
      model: template.model, launch: template.launch, brief: template.brief, subagents: { _tag: 'None' as const },
      subscription: [...draft.subscriptions.keys()][0]!,
      why: Rationale.make('Runs the roles this plan assigns.'), checks: template.checks }
    setExtra([...extra, member])
  }
  const addSubscription = (plan: string) => {
    const base = plan.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/-+$/u, '')
    let account = base
    for (let index = 2; draft.subscriptions.has(SubscriptionKey.make('subscription:' + account)); index++)
      account = `${base}-${index}`
    const key = SubscriptionKey.make('subscription:' + account)
    const subscription = { key, account: AccountName.make(account),
      plan: PlanName.make(plan), usageWindow: WindowMinutes.make(300), sessions: { _tag: 'Unlimited' as const },
      estimate: { _tag: 'NoEstimate' as const } }
    change({ ...draft, subscriptions: new Map(draft.subscriptions).set(key, subscription) })
    setSubscriptionForm(false)
  }
  useEffect(() => {
    const element = graph.current
    if (!element) return
    const measure = () => {
      const frame = element.getBoundingClientRect()
      if (!frame.width) return
      const owners = new Map<string, string>()
      for (const member of draft.staff.values())
        for (const key of member.roles) owners.set(key, member.key)
      const boxes = new Map([...element.querySelectorAll<HTMLElement>('[data-staff-role]')]
        .flatMap((box) => box.dataset.staffRole === undefined ? [] : [[box.dataset.staffRole, box.getBoundingClientRect()] as const]))
      const cards = new Map([...element.querySelectorAll<HTMLElement>('[data-staff-card]')]
        .flatMap((card) => card.dataset.staffCard === undefined ? [] : [[card.dataset.staffCard, card.getBoundingClientRect()] as const]))
      const next: Array<{ role: string; d: string }> = []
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
        next.push({ role, d: `M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}` })
      }
      setArrows(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    for (const box of element.querySelectorAll('[data-staff-role], [data-staff-card]')) observer.observe(box)
    return () => observer.disconnect()
  }, [draft])
  const send = async () => {
    if (!onSend) return
    if (extra.length) { setFailure('Assign every new staff a role before sending.'); return }
    const checked = validateStaffing(project, draft, 'submit')
    if (Result.isFailure(checked)) { setFailure(checked.failure.why); return }
    setSending(true)
    try { setFailure(await onSend(draft)) } finally { setSending(false) }
  }
  return html`<section aria-label="Staffing arrangement">
    <style>${`
      .staffing-card .kv { display: grid; grid-template-columns: 8.5rem minmax(0, 1fr); gap: 2px 10px; align-items: baseline; }
      .staffing-card .kv .k { width: auto; }
      .staffing-card .kv .v { white-space: normal; overflow-wrap: anywhere; font-family: inherit; font-size: 13px; }
    `}</style>
    <section class="staffing-cost" aria-label="Subscriptions">
      <div class="staffing-cost-head"><h3>Cost per one project</h3>
        ${editable ? html`<button class="btn" disabled=${sending} onClick=${() => setSubscriptionForm(true)}>Add subscription</button>` : null}</div>
      ${[...draft.subscriptions.values()].map((subscription) => html`
        <div class="staffing-cost-row" key=${subscription.key}>
          <strong>${subscriptionWords(subscription)}</strong>
          ${subscription.estimate._tag === 'Estimated' ? html`
            <div class="staffing-cost-share">
              <div class="staffing-meter" role="meter" aria-label=${subscriptionWords(subscription)}
                aria-valuemin="0" aria-valuemax="100"
                aria-valuenow=${Math.min(100, Math.round(subscription.estimate.share * 1000) / 10)}>
                <span style=${{ width: `${Math.min(100, subscription.estimate.share * 100)}%` }}></span>
              </div>
              <small><strong>${estimateLine(subscription)}</strong></small>
            </div>` : html`<small class="muted">No estimate</small>`}
        </div>`)}
    </section>
    <div class="staffing-graph" ref=${graph}>
      <svg class="staffing-arrows" aria-hidden="true">
        <defs><marker id=${marker} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto">
          <path d="M 0 0 L 8 4 L 0 8 z" fill="currentColor" />
        </marker></defs>
        ${arrows.map(({ role, d }) => html`<g key=${role}>
          <path data-arrow-role=${role} d=${d} fill="none" stroke="currentColor" stroke-width="1.5"
            marker-end=${`url(#${marker})`} />
        </g>`)}
      </svg>
      ${pairs.map(({ staff: member, roles: held }) => {
        const subagents = member.subagents
        const count = subagentCount(member)
        return html`<div class="staffing-pair" key=${member.key}>
        <div class="staffing-roles">
          ${held.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${roleKindWords(project, role)}</span>
            ${editable ? html`<label><span>Staff</span>
              <select aria-label=${`Staff for ${role.name}`} value=${member.key}
                onChange=${(event: Event) => moveRole(role.key,
                  StaffKey.make((event.currentTarget as HTMLSelectElement).value))}>
                ${staff.map((candidate) => html`<option key=${candidate.key} value=${candidate.key}>${candidate.name}</option>`)}
              </select></label>` : null}
          </div>`)}
        </div>
        <article class="staffing-card" data-staff-card=${member.key} aria-label=${`Staff ${member.name}`}>
          <div class="staffing-card-head"><h3>${member.name}</h3>
            ${editable && held.length === 0 ? html`<button class="btn" disabled=${sending}
              aria-label=${`Remove ${member.name}`} onClick=${() => setRemoving(member)}>Remove</button>` : null}</div>
          ${editable
            ? html`<label class="field"><span>Model</span><input value=${member.model} placeholder="Model name"
                onInput=${(event: Event) => editStaff(member.key, { model: ModelName.make((event.currentTarget as HTMLInputElement).value) })} /></label>
              <label class="field"><span>Launch command</span><input class="staffing-launch" value=${member.launch}
                placeholder="Command with {session}"
                onInput=${(event: Event) => editStaff(member.key, { launch: LaunchText.make((event.currentTarget as HTMLInputElement).value) })} /></label>
              <label class="field"><span>Custom instruction</span><input class="staffing-brief"
                value=${member.brief._tag === 'Present' ? member.brief.text : ''}
                placeholder="Optional instruction"
                onInput=${(event: Event) => editStaff(member.key, { brief: nextBrief((event.currentTarget as HTMLInputElement).value) })} /></label>`
            : html`<div class="kv"><span class="k">Model</span><span class="v">${member.model}</span></div>
              <div class="kv"><span class="k">Launch command</span><span class="v"><code>${member.launch}</code></span></div>
              <div class="kv"><span class="k">Custom instruction</span><span class="v">${member.brief._tag === 'Present'
                ? member.brief.text : 'None'}</span></div>`}
          ${editable ? html`<label class="field"><span>Subscription</span>
            <select value=${member.subscription}
              onChange=${(event: Event) => editStaff(member.key, { subscription:
                SubscriptionKey.make((event.currentTarget as HTMLSelectElement).value) })}>
              ${[...draft.subscriptions.values()].map((subscription) => html`<option key=${subscription.key}
                value=${subscription.key}>${subscriptionWords(subscription)}</option>`)}
            </select></label>`
            : plan.subscriptions.get(member.subscription) === undefined
              ? html`<p class="muted">The plan has no subscription for this staff.</p>`
              : html`<div class="kv"><span class="k">Subscription</span>
                  <span class="v">${subscriptionWords(plan.subscriptions.get(member.subscription)!)}</span></div>`}
          <div class="staffing-allowance">
            ${editable ? html`<button class="btn" aria-label=${`Decrease allowed subagents for ${member.name}`}
              disabled=${sending || subagents._tag === 'None'}
              onClick=${() => changeSubagents(member, count - 1)}>−</button>` : null}
            <output aria-label=${`Allowed subagents for ${member.name}`}>${count}</output>
            ${editable ? html`<button class="btn" aria-label=${`Increase allowed subagents for ${member.name}`}
              disabled=${sending}
              onClick=${() => changeSubagents(member, count + 1)}>+</button>` : null}
            <span>allowed subagents</span>
          </div>
          ${subagents._tag === 'Present' ? editable
            ? html`<label class="field"><span>Subagent model</span>
                <input aria-label=${`Subagent model for ${member.name}`} value=${subagents.model}
                  placeholder="Model name"
                  onInput=${(event: Event) => editStaff(member.key, { subagents: {
                    ...subagents, model: ModelName.make((event.currentTarget as HTMLInputElement).value) } })} /></label>
              <fieldset class="staffing-subagent-roles"><legend>Subagent roles for ${member.name}</legend>
                ${held.map((role) => {
                  const checked = subagents.roles.includes(role.key)
                  return html`<label key=${role.key}><input type="checkbox" checked=${checked}
                    disabled=${sending} aria-label=${`Subagent role ${role.name} for ${member.name}`}
                    onChange=${() => editStaff(member.key, { subagents: withSubagentRoles(subagents,
                      checked ? subagents.roles.filter((key) => key !== role.key)
                        : [...subagents.roles, role.key]) })} /> ${role.name}</label>`
                })}
              </fieldset>`
            : html`<div class="kv"><span class="k">Subagent model</span><span class="v">${subagents.model}</span></div>
              <div class="kv"><span class="k">Subagent roles</span><span class="v">${subagents.roles.map((key) =>
                roles.find((role) => role.key === key)?.name ?? key).join(', ') || 'None'}</span></div>` : null}
          ${held.length ? html`<ul class="staffing-card-roles" aria-label="Assigned roles">
            ${held.map((role) => html`<li key=${role.key}>${role.name}</li>`)}</ul>` : null}
        </article>
      </div>`
      })}
      ${unassigned.length ? html`<div class="staffing-pair">
        <div class="staffing-roles">
          ${unassigned.map((role) => html`<div class="staffing-role-box" key=${role.key} data-staff-role=${role.key}>
            <strong>${role.name}</strong><span class="muted">${roleKindWords(project, role)}</span></div>`)}
        </div>
        <article class="staffing-card" aria-label="Unassigned roles">
          <div class="staffing-card-head"><h3>No staff yet</h3></div>
          <p class="muted">Assign every role to a staff before the host reviews this plan.</p>
        </article>
      </div>` : null}
    </div>
    ${editable ? html`<div class="staffing-new"><button class="btn" disabled=${sending} onClick=${addStaff}>New staff</button></div>
      <div class="staffing-actions"><button class="btn primary" disabled=${sending} onClick=${send}>Send the staffing for review</button></div>
      ${failure ? html`<p role="alert">${failure}</p>` : null}` : null}
    ${removing ? modal({ title: Name.make('Remove empty staff?'), kind: Name.make('wide'), headingAside: null,
      onClose: () => setRemoving(null), children: html`<div class="review-detail">
        <p>${removing.name} has no assigned roles.</p>
        <div class="modal-foot"><button class="btn" onClick=${() => setRemoving(null)}>Cancel</button>
          <button class="btn primary" onClick=${() => {
            change({ ...draft, staff: new Map([...draft.staff].filter(([key]) => key !== removing.key)) })
            setExtra(extra.filter((member) => member.key !== removing.key))
            setRemoving(null)
          }}>Remove staff</button></div></div>` }) : null}
    ${subscriptionForm ? modal({ title: Name.make('Add subscription'), kind: Name.make('wide'), headingAside: null,
      onClose: () => setSubscriptionForm(false), children: html`<form class="review-detail" onSubmit=${(event: Event) => {
        event.preventDefault()
        if (!planName.trim()) return
        addSubscription(planName.trim())
      }}>
        <label class="field"><span>Plan</span><input required value=${planName}
          onInput=${(event: Event) => setPlanName((event.currentTarget as HTMLInputElement).value)} /></label>
        <div class="modal-foot"><button type="button" class="btn" onClick=${() => setSubscriptionForm(false)}>Cancel</button>
          <button class="btn primary" disabled=${!planName.trim()}>Add subscription</button></div>
      </form>` }) : null}
  </section>`
}
export const staffingView = (props: Parameters<typeof StaffingView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffingView} ...${props} key=${key} />`
