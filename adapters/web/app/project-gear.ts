// The gear: the old page's three tabs (Settings, Directions, Agents) over the project the journal
// folded. There is no settings file: the facts are read from the domain, settings/staffing/roles/
// directions change through proposals, and theme and sound are this browser's preferences.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import {
  Name, ProposalKey, ProposalValue, Rationale, refuse, responsibilityOf, roleOf, rolesOf, projectStaffing, settingsOf, settingsVersion, staffingVersion, subscriptionOf,
  type Of, type Project, type Proposal as ProjectProposal, type VersionNumber,
  type Refusal as ProjectRefusal, type StaffSession, type StoredEvent,
} from '../../../core/schema/project.ts'
import { acceptedDirections } from '../../../core/derived/project/next-step.ts'
import { usageEstimate } from '../../../core/derived/project/usage.ts'
import { randomKey } from './keys.ts'
import { activationPanel } from './project-activation.ts'
import {
  addressWords, capacityWords, estimateWords, roleKindWords, roleModel, staffingRows, subagentsWords, subscriptionsInUse,
  type StaffSessionRow, type StaffingRow,
} from './model.ts'
import { inline, markdown } from './markdown.ts'
import { roleIcon } from './role-icon.ts'
import { summaryView } from './summary.ts'
import { icons, icon } from './icons.ts'
import { modal } from './modal.ts'
import type { ScreenProps } from './project-shell.ts'
import type { Sound, Theme } from './theme.ts'

type Tab = 'settings' | 'directions' | 'agents'

const TABS: ReadonlyArray<{ readonly id: Tab; readonly label: string; readonly mark: ReturnType<typeof icon> }> = [
  { id: 'settings', label: 'Settings', mark: icon(icons.gear, 15) },
  { id: 'directions', label: 'Directions', mark: icon(icons.review, 15) },
  { id: 'agents', label: 'Agents', mark: icon(icons.bot, 15) },
]

const phaseWords = (phase: Project['phase']): string =>
  phase._tag === 'Active' ? 'Active · work NotStarted' : phase._tag

const sessionWords = (session: StaffSession): string => {
  switch (session._tag) {
    case 'Starting': return 'Starting'
    case 'Live': return `Live · ${addressWords(session.address)}`
    case 'Paused': return `Paused · ${addressWords(session.address)}`
    case 'Ended': return 'Ended'
    default: return session
  }
}

const sessionOf = (session: StaffSessionRow): string =>
  session._tag === 'NoSession' ? 'No session yet' : sessionWords(session.session)

function Preferences({ theme, flipTheme, sound, flipSound }: {
  readonly theme: Theme
  readonly flipTheme: () => void
  readonly sound: Sound
  readonly flipSound: () => void
}) {
  return html`<section class="gear-section" aria-label="Theme and sound">
    <h3 class="section-title">${icon(icons.check, 14)} Theme and sound</h3>
    <div class="grid2">
      <div class="field"><span>Theme</span>
        <div class="segmented" role="group" aria-label="Theme">
          <button class="btn" aria-pressed=${theme === 'light'}
            onClick=${() => { if (theme !== 'light') flipTheme() }}>Light</button>
          <button class="btn" aria-pressed=${theme === 'dark'}
            onClick=${() => { if (theme !== 'dark') flipTheme() }}>Dark</button>
        </div>
      </div>
      <label class="field check"><input type="checkbox" checked=${sound === 'on'} onChange=${flipSound} />
        <span>Play a sound when something new waits for you</span></label>
    </div>
    <p class="muted">These two live in this browser; they are not part of the project journal.</p>
  </section>`
}
export const preferences = (props: Parameters<typeof Preferences>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Preferences} ...${props} key=${key} />`

function Roles({ project }: {
  readonly project: Project
}) {
  return html`<section class="gear-section" aria-label="Roles">
    <h3 class="section-title">${icon(icons.bot, 14)} Roles</h3>
    <ul class="gear-list">${rolesOf(project).map((role) => {
      const responsibility = responsibilityOf(project, role.key)
      if (!responsibility) return null
      return html`<li class="gear-item" key=${role.key}>
      <div class="gear-item-head">${roleIcon({ icon: role.icon, name: role.name })}
        <strong>${role.name}</strong><span class="chip">${roleKindWords(project, role)}</span>
        <span class="muted">responsibility v${responsibility.number}</span></div>
      <div class="gear-text">${summaryView({ summary: responsibility.value.summary })}</div>
      <details><summary>Responsibility</summary>
        ${markdown({ text: responsibility.value.introduction })}
        <ul class="gear-duties">${responsibility.value.duties.map((duty) => html`<li key=${duty}>
          ${inline({ text: duty })}</li>`)}</ul>
      </details>
    </li>`
    })}</ul>
  </section>`
}
export const gearRoles = (props: Parameters<typeof Roles>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Roles} ...${props} key=${key} />`

function Subscriptions({ project, events }: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
}) {
  const plan = projectStaffing(project)
  const inUse = new Set(subscriptionsInUse(project).map(({ key }) => key))
  return html`<section class="gear-section" aria-label="Subscriptions">
    <h3 class="section-title">Subscriptions</h3>
    <ul class="gear-list">${[...(plan?.subscriptions.values() ?? [])].map((subscription) => html`<li class="gear-item" key=${subscription.key}>
      <div class="gear-item-head"><strong>${subscription.plan} · ${subscription.account}</strong>
        ${inUse.has(subscription.key) ? html`<span class="chip">In use</span>` : null}</div>
      <div class="kv"><span class="k">Window</span><span class="v">${subscription.usageWindow} minutes</span></div>
      <div class="kv"><span class="k">Sessions</span><span class="v">${subscription.sessions._tag === 'Limited'
        ? `${subscription.sessions.max} at a time` : 'Unlimited'}</span></div>
      <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(usageEstimate(project, subscription, events))}</span></div>
    </li>`)}</ul>
  </section>`
}
export const subscriptions = (props: Parameters<typeof Subscriptions>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Subscriptions} ...${props} key=${key} />`

function SettingsTab({ project, history, events, submit, markerFiles, theme, flipTheme, sound, flipSound }: {
  readonly project: Project
  readonly history: ScreenProps['history']
  readonly events: readonly StoredEvent[]
  readonly submit: ScreenProps['submit']
  readonly markerFiles: ScreenProps['markerFiles']
  readonly theme: Theme
  readonly flipTheme: () => void
  readonly sound: Sound
  readonly flipSound: () => void
}) {
  return html`<div>
    ${preferences({ theme, flipTheme, sound, flipSound })}
    <section class="gear-section">
      ${activationPanel({ project, guidance: history.guidance, submit, markerFiles })}
    </section>
    ${gearSettings({ project, guidance: history.guidance, submit })}
    ${gearRoles({ project })}
    ${subscriptions({ project, events })}
  </div>`
}
export const settingsTab = (props: Parameters<typeof SettingsTab>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${SettingsTab} ...${props} key=${key} />`

const decodeProposal = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })
const countIn = (fields: FormData, name: string) => {
  const text = String(fields.get(name) ?? '').trim()
  return text === '' ? Number.NaN : Number(text)
}

// A settings change is one checked Settings value: before activation it is a reviewed
// Settings proposal, and after activation the owner opens its draft and accepts it at once.
export const settingsProposal = (fields: FormData) => decodeProposal({
  _tag: 'Settings', retryLimit: countIn(fields, 'retryLimit'), hostWait: countIn(fields, 'hostWait'),
})

const activeSettings = (project: Project) =>
  project.phase._tag === 'Active' || project.phase._tag === 'Started'

const pendingSettings = (project: Project) =>
  [...project.proposals.values()].filter(({ subject, phase }) =>
    subject.value._tag === 'Settings' && phase._tag !== 'Accepted' && phase._tag !== 'Removed')

// A Drafting Settings proposal is the line the gear edits. It submits new values into that line
// (the engine's Drafting.submit carries them) instead of opening a second proposal; only the
// proposer may send it again, so a staff's draft is named and left with its proposer.
export const settingsDraft = (project: Project) =>
  pendingSettings(project).find(({ phase, subject }) =>
    phase._tag === 'Drafting' && subject._tag === 'Onboarding')

// The gear's one submission. Before activation it edits the draft or opens and submits a new
// Settings proposal; after activation the single open also accepts the draft in the same journal
// append. A value equal to the current settings is refused by the engine.
export const settingsSubmit = async (
  project: Project, fields: FormData, submit: ScreenProps['submit'],
): Promise<ProjectRefusal | null> => {
  const decoded = settingsProposal(fields)
  if (Result.isFailure(decoded) || decoded.success._tag !== 'Settings')
    return refuse('InvalidInput', Rationale.make('Use a retry limit and a whole host wait of one minute or more.'))
  const value = decoded.success
  if (!activeSettings(project)) {
    const draft = settingsDraft(project)
    if (draft) {
      const sent = await submit({ read: project.read, line: 'Proposal', key: draft.key,
        _tag: 'submit', move: 'submit', input: { value, risk: { _tag: 'None' } } })
      return Result.isFailure(sent) ? sent.failure : null
    }
    const key = ProposalKey.make(randomKey('proposal'))
    const opened = await submit({ read: project.read, line: 'Proposal', key,
      _tag: 'open', move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
    if (Result.isFailure(opened)) return opened.failure
    const sent = await submit({ read: opened.success.read, line: 'Proposal', key,
      _tag: 'submit', move: 'submit', input: { value, risk: { _tag: 'None' } } })
    return Result.isFailure(sent) ? sent.failure : null
  }
  const key = ProposalKey.make(randomKey('proposal'))
  const opened = await submit({ read: project.read, line: 'Proposal', key,
    _tag: 'open', move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
  return Result.isFailure(opened) ? opened.failure : null
}

// The owner can remove a Drafting Settings draft whose proposer cannot send it again (the staff
// session may be gone). The checked Proposal remove is the existing move; a Human owner only.
export const settingsRemove = async (
  project: Project, submit: ScreenProps['submit'],
): Promise<ProjectRefusal | null> => {
  const draft = settingsDraft(project)
  if (!draft || draft.proposer._tag === 'Human')
    return refuse('WrongMove', Rationale.make('Remove a settings draft the owner does not own.'))
  const removed = await submit({ read: project.read, line: 'Proposal', key: draft.key,
    _tag: 'remove', move: 'remove', input: {} })
  return Result.isFailure(removed) ? removed.failure : null
}

const pendingWords = (phase: ProjectProposal['phase']): string => {
  switch (phase._tag) {
    case 'Drafting': return 'A settings change is a draft. The form edits it.'
    case 'Reviewing': return 'A settings change is with the host for review.'
    case 'WaitingForOwner': return 'A settings change waits for your acceptance.'
    default: return ''
  }
}

function Settings({ project, guidance, submit }: {
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly submit: ScreenProps['submit']
}) {
  const current = settingsOf(project, guidance)
  const accepted = settingsVersion(project, guidance)
  const active = activeSettings(project)
  const pending = pendingSettings(project)
  const draft = settingsDraft(project)
  // Editing the draft starts from the draft's own value, not from the accepted one.
  const shown = draft?.subject.value._tag === 'Settings' ? draft.subject.value : current
  const mine = draft?.proposer._tag === 'Human'
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  const [busy, setBusy] = useState(false)
  const removeDraft = async () => {
    if (busy) return
    setBusy(true)
    try {
      setFailure(await settingsRemove(project, submit))
    } finally { setBusy(false) }
  }
  if (active) return html`<section class="gear-section" aria-label="Project settings">
    <h3 class="section-title">${icon(icons.check, 14)} Project settings</h3>
    <div class="kv"><span class="k">Version</span><span class="v">${accepted
      ? `v${accepted.number} · accepted in ${accepted.acceptedIn}`
      : 'Built-in defaults'}</span></div>
    <div class="kv"><span class="k">Retry limit</span><span class="v">${current.retryLimit}</span></div>
    <div class="kv"><span class="k">Host wait</span><span class="v">${current.hostWait} minutes</span></div>
    <p class="muted">A settings change applies at once as your act. An attempt keeps the retry
      limit it began under.</p>
    <form onSubmit=${async (event: SubmitEvent) => {
      event.preventDefault()
      const form = event.currentTarget
      if (!(form instanceof HTMLFormElement) || busy) return
      setBusy(true)
      try {
        setFailure(await settingsSubmit(project, new FormData(form), submit))
      } finally { setBusy(false) }
    }}>
      <label class="field">Retry limit<input name="retryLimit" type="number" min="0" step="1"
        value=${current.retryLimit} required /></label>
      <label class="field">Host wait in minutes<input name="hostWait" type="number" min="1" step="1"
        value=${current.hostWait} required /></label>
      <button class="btn primary" disabled=${busy}>Apply settings</button>
    </form>
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </section>`
  return html`<section class="gear-section" aria-label="Project settings">
    <h3 class="section-title">${icon(icons.check, 14)} Project settings</h3>
    <div class="kv"><span class="k">Version</span><span class="v">${accepted
      ? `v${accepted.number} · accepted in ${accepted.acceptedIn}`
      : 'Built-in defaults'}</span></div>
    <div class="kv"><span class="k">Retry limit</span><span class="v">${current.retryLimit}</span></div>
    <div class="kv"><span class="k">Host wait</span><span class="v">${current.hostWait} minutes</span></div>
    <p class="muted">A setting changes only by an accepted proposal. An attempt keeps the retry
      limit it began under.</p>
    ${draft ? html`<p class="muted" role="status">${mine
      ? 'The form edits the draft; sending it returns it to the host for review.'
      : 'This draft waits for its proposer. Remove it to unblock a new settings change.'}</p>` : null}
    ${draft && !mine ? html`<div class="review-actions">
      <button class="btn" type="button" disabled=${busy} onClick=${() => void removeDraft()}>Remove draft</button>
    </div>` : null}
    <form onSubmit=${async (event: SubmitEvent) => {
      event.preventDefault()
      const form = event.currentTarget
      if (!(form instanceof HTMLFormElement) || busy || (draft !== undefined && !mine)) return
      setBusy(true)
      try {
        setFailure(await settingsSubmit(project, new FormData(form), submit))
      } finally { setBusy(false) }
    }}>
      <label class="field">Retry limit<input name="retryLimit" type="number" min="0" step="1"
        value=${shown.retryLimit} disabled=${draft !== undefined && !mine} required /></label>
      <label class="field">Host wait in minutes<input name="hostWait" type="number" min="1" step="1"
        value=${shown.hostWait} disabled=${draft !== undefined && !mine} required /></label>
      <button class="btn primary" disabled=${busy || (draft !== undefined && !mine)}>${draft
        ? 'Send the draft for review' : 'Send for review'}</button>
    </form>
    ${pending.some(({ phase }) => phase._tag !== 'Drafting')
      ? html`<p class="muted" role="status">${pending.filter(({ phase }) => phase._tag !== 'Drafting')
        .map(({ phase }) => pendingWords(phase)).join(' ')}</p>` : null}
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </section>`
}
export const gearSettings = (props: Parameters<typeof Settings>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Settings} ...${props} key=${key} />`

const proposalAt = (
  project: Project, version: { readonly value: ProposalValue; readonly number: Of<typeof VersionNumber> },
) => {
  const value = version.value
  if (value._tag !== 'Direction') return undefined
  return [...project.proposals.values()].find((proposal) =>
    proposal.phase._tag === 'Accepted' && proposal.subject.value._tag === 'Direction' &&
    proposal.subject.value.name === value.name && proposal.phase.number === version.number)
}

function Directions({ project, guidance, openDirection }: {
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly openDirection: ScreenProps['openDirection']
}) {
  const directions = acceptedDirections(project, guidance)
  return html`<section class="gear-section" aria-label="Current directions">
    <h3 class="section-title">${icon(icons.review, 14)} Directions</h3>
    ${directions.length ? html`<ul class="gear-list">${directions.map((version) => {
      const proposal = proposalAt(project, version)
      return html`<li class="gear-item" key=${version.value.name + ':' + version.number}>
        <div class="gear-item-head"><strong>${version.value.name}</strong>
          <span class="muted">v${version.number} · accepted in ${version.acceptedIn}</span></div>
        <div class="gear-text">${summaryView({ summary: version.value.summary })}</div>
        <p class="muted">${version.value.source._tag === 'Company'
          ? `${version.value.source.repository} · ${version.value.source.commit.slice(0, 12)} · ${version.value.source.folder}`
          : 'Written for this project'}</p>
        ${proposal ? html`<button class="btn small" onClick=${() => openDirection(proposal.key)}>
          Open the direction</button>` : null}
      </li>`
    })}</ul>` : html`<p class="muted">No direction is accepted yet.</p>`}
  </section>`
}
export const gearDirections = (props: Parameters<typeof Directions>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Directions} ...${props} key=${key} />`

function Agents({ project, events }: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
}) {
  return html`<section class="gear-section" aria-label="Agents">
    <h3 class="section-title">${icon(icons.bot, 14)} Agents</h3>
    <ul class="gear-list">${staffingRows(project, events).map((row) => row._tag === 'Unstaffed'
      ? html`<li class="gear-item" key=${row.role.key}>
        <div class="gear-item-head">${roleIcon({ icon: row.role.icon, name: row.role.name })}
          <strong>${row.role.name}</strong><span class="chip">${roleKindWords(project, row.role)}</span></div>
        <p class="muted">No staff serves this role yet.</p>
      </li>`
      : agentItem({ project, row }))}</ul>
  </section>`
}
export const agents = (props: Parameters<typeof Agents>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Agents} ...${props} key=${key} />`

type StaffedRow = Extract<StaffingRow, { _tag: 'Staffed' }>

function AgentItem({ project, row }: {
  readonly project: Project
  readonly row: StaffedRow
}) {
  const subscription = subscriptionOf(project, row.staff)
  return html`<li class="gear-item" key=${row.role.key}>
    <div class="gear-item-head">${roleIcon({ icon: row.role.icon, name: row.role.name })}
      <strong>${row.staff.name}</strong>
      <span class="chip">${roleModel(row.staff, row.role.key)}</span>
      <span class="muted">${row.role.name} · ${roleKindWords(project, row.role)}</span></div>
    <div class="kv"><span class="k">Session</span><span class="v">${sessionOf(row.session)}</span></div>
    <div class="kv"><span class="k">Launch</span><span class="v"><code class="gear-launch">${row.staff.launch}</code></span></div>
    <div class="kv"><span class="k">Capacity</span><span class="v">${capacityWords(row.capacity).join(' · ')}</span></div>
    <div class="kv"><span class="k">Subagents</span><span class="v">${subagentsWords(project, row.staff)}</span></div>
    <div class="kv"><span class="k">Subscription</span><span class="v">${subscription
      ? `${subscription.plan} · ${subscription.account}` : 'None'}</span></div>
    <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(row.estimate)}</span></div>
    <div class="muted">roles · ${row.staff.roles.map((key) => roleOf(project.roles, key)?.name ?? key).join(', ')}</div>
    <p class="muted">why · ${row.staff.why}</p>
  </li>`
}
export const agentItem = (props: Parameters<typeof AgentItem>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${AgentItem} ...${props} key=${key} />`

function Gear({ project, history, events, submit, markerFiles, theme, flipTheme, sound, flipSound, openDirection, onClose }: {
  readonly project: ScreenProps['project']
  readonly history: ScreenProps['history']
  readonly events: readonly StoredEvent[]
  readonly submit: ScreenProps['submit']
  readonly markerFiles: ScreenProps['markerFiles']
  readonly theme: Theme
  readonly flipTheme: () => void
  readonly sound: Sound
  readonly flipSound: () => void
  readonly openDirection: ScreenProps['openDirection']
  readonly onClose: () => void
}) {
  const [tab, setTab] = useState<Tab>('settings')
  const note = activeSettings(project)
    ? `The project's own facts, read from the journal. There is no settings file:
      the retry limit and host wait change at once as the owner's act, a staff's launch command
      and subscription are on the Agents tab, and staffing, roles and directions change through
      proposals. Theme and sound are this browser's preferences.`
    : `The project's own facts, read from the journal. There is no settings file:
      the retry limit and host wait change through a reviewed settings proposal, a staff's launch
      command and subscription are on the Agents tab, and staffing, roles and directions change
      through proposals. Theme and sound are this browser's preferences.`
  const body = html`<p class="modal-note">${note}</p>
    <div class="gear-facts" aria-label="Project facts">
      <div class="kv"><span class="k">Owner</span><span class="v">the owner</span></div>
      <div class="kv"><span class="k">Phase</span><span class="v">${phaseWords(project.phase)}</span></div>
      <div class="kv"><span class="k">Read</span><span class="v">${project.read}</span></div>
      <div class="kv"><span class="k">Staffing</span><span class="v">${staffingVersion(project) ? 'Accepted · version ' + staffingVersion(project)!.number : 'Opening plan'}</span></div>
      <div class="kv"><span class="k">Settings</span><span class="v">${settingsVersion(project, history.guidance)?.number ?? 'defaults'}</span></div>
    </div>
    <div class="tabs" role="tablist" aria-label="Settings sections">
      ${TABS.map(({ id, label, mark }) => html`<button class="tab" role="tab" key=${id}
        aria-selected=${tab === id} onClick=${() => setTab(id)}>${mark}${label}</button>`)}
    </div>
    <div class="gear-body">
      ${tab === 'settings' ? settingsTab({ project, history, events, submit,
        markerFiles, theme, flipTheme, sound, flipSound })
        : tab === 'directions' ? gearDirections({ project, guidance: history.guidance, openDirection })
          : agents({ project, events })}
    </div>`
  return modal({
    title: Name.make('Settings'), kind: Name.make('gear wide'), onClose,
    headingAside: html`<span class="heading-mark" aria-hidden="true">${icon(icons.gear, 18)}</span>`,
    children: body,
  })
}
export const gear = (props: Parameters<typeof Gear>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${Gear} ...${props} key=${key} />`
