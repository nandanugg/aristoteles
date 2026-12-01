// The gear: the old page's three tabs (Settings, Directions, Agents) over the project the journal
// folded. There is no settings file: the facts are read from the domain, staffing/roles/directions
// change through proposals, and theme and sound are this browser's preferences.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import {
  Name, roleOf, subscriptionOf, type EventNumber, type Of, type Project, type StaffSession, type StoredEvent,
} from '../../../core/schema/project.ts'
import { usageEstimate } from '../../../core/derived/project/usage.ts'
import { ActivationPanel } from './project-activation.ts'
import {
  capacityWords, directionCards, estimateWords, planOf, staffingRows, subscriptionsInUse,
  type StaffSessionRow, type StaffingRow,
} from './model.ts'
import { Inline, Markdown } from './markdown.ts'
import { ICONS, icon } from './icons.ts'
import { Modal } from './modal.ts'
import type { ScreenProps } from './project-shell.ts'
import type { Sound, Theme } from './theme.ts'

type Tab = 'settings' | 'directions' | 'agents'

const TABS: ReadonlyArray<{ readonly id: Tab; readonly label: string; readonly mark: ReturnType<typeof icon> }> = [
  { id: 'settings', label: 'Settings', mark: icon(ICONS.gear, 15) },
  { id: 'directions', label: 'Directions', mark: icon(ICONS.review, 15) },
  { id: 'agents', label: 'Agents', mark: icon(ICONS.bot, 15) },
]

const phaseWords = (phase: Project['phase']): string =>
  phase._tag === 'Active' ? `${phase._tag} · work ${phase.work._tag}` : phase._tag

const sessionWords = (session: StaffSession): string => {
  switch (session._tag) {
    case 'Starting': return 'Starting'
    case 'Live': return `Live · pane ${session.pane.address}`
    case 'Paused': return `Paused · pane ${session.pane.address}`
    case 'Ended': return 'Ended'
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
    <h3 class="section-title">${icon(ICONS.check, 14)} Theme and sound</h3>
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

function Roles({ project }: { readonly project: Project }) {
  return html`<section class="gear-section" aria-label="Roles">
    <h3 class="section-title">${icon(ICONS.bot, 14)} Roles</h3>
    <ul class="gear-list">${[...project.roles.values()].map((role) => html`<li class="gear-item" key=${role.key}>
      <div class="gear-item-head"><strong>${role.name}</strong><span class="chip">${role._tag}</span>
        <span class="muted">responsibility v${role.responsibility.number}</span></div>
      <div class="gear-text"><${Inline} text=${role.responsibility.value.summary} /></div>
      <details><summary>Responsibility</summary>
        <${Markdown} text=${role.responsibility.value.introduction} />
        <ul class="gear-duties">${role.responsibility.value.duties.map((duty) => html`<li key=${duty}>
          <${Inline} text=${duty} /></li>`)}</ul>
      </details>
    </li>`)}</ul>
  </section>`
}

function Subscriptions({ project, events }: { readonly project: Project; readonly events: readonly StoredEvent[] }) {
  const plan = planOf(project)
  const inUse = new Set(subscriptionsInUse(project).map(({ key }) => key))
  return html`<section class="gear-section" aria-label="Subscriptions">
    <h3 class="section-title">Subscriptions</h3>
    <ul class="gear-list">${[...plan.subscriptions.values()].map((subscription) => html`<li class="gear-item" key=${subscription.key}>
      <div class="gear-item-head"><strong>${subscription.provider} ${subscription.plan}</strong>
        <span class="muted">${subscription.account}</span>
        ${inUse.has(subscription.key) ? html`<span class="chip">In use</span>` : null}</div>
      <div class="kv"><span class="k">Window</span><span class="v">${subscription.usageWindow} minutes</span></div>
      <div class="kv"><span class="k">Sessions</span><span class="v">${subscription.sessions._tag === 'Limited'
        ? `${subscription.sessions.max} at a time` : 'Unlimited'}</span></div>
      <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(usageEstimate(project, subscription, events))}</span></div>
    </li>`)}</ul>
  </section>`
}

function SettingsTab({ project, events, submit, markerFiles, theme, flipTheme, sound, flipSound }: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly submit: ScreenProps['submit']
  readonly markerFiles: ScreenProps['markerFiles']
  readonly theme: Theme
  readonly flipTheme: () => void
  readonly sound: Sound
  readonly flipSound: () => void
}) {
  return html`<div>
    <${Preferences} theme=${theme} flipTheme=${flipTheme} sound=${sound} flipSound=${flipSound} />
    <section class="gear-section">
      <${ActivationPanel} project=${project} submit=${submit} markerFiles=${markerFiles} />
    </section>
    <${Roles} project=${project} />
    <${Subscriptions} project=${project} events=${events} />
  </div>`
}

const proposalAt = (project: Project, acceptedIn: Of<typeof EventNumber>) =>
  [...project.proposals.values()].find(({ phase }) =>
    phase._tag === 'Accepted' && phase.version.acceptedIn === acceptedIn)

function Directions({ project, openDirection }: {
  readonly project: Project
  readonly openDirection: ScreenProps['openDirection']
}) {
  const directions = directionCards(project)
  return html`<section class="gear-section" aria-label="Current directions">
    <h3 class="section-title">${icon(ICONS.review, 14)} Directions</h3>
    ${directions.length ? html`<ul class="gear-list">${directions.map((version) => {
      const proposal = proposalAt(project, version.acceptedIn)
      return html`<li class="gear-item" key=${version.acceptedIn}>
        <div class="gear-item-head"><strong>${version.value.name}</strong>
          <span class="muted">v${version.number} · accepted in ${version.acceptedIn}</span></div>
        <div class="gear-text"><${Inline} text=${version.value.summary} /></div>
        <details><summary>Direction text</summary><${Markdown} text=${version.value.text} /></details>
        <p class="muted">${version.value.source._tag === 'Company'
          ? `${version.value.source.repository} · ${version.value.source.commit.slice(0, 12)} · ${version.value.source.folder}`
          : 'Written for this project'}</p>
        ${proposal ? html`<button class="btn small" onClick=${() => openDirection(proposal.key)}>
          Open the direction</button>` : null}
      </li>`
    })}</ul>` : html`<p class="muted">No direction is accepted yet.</p>`}
  </section>`
}

function Agents({ project, events }: { readonly project: Project; readonly events: readonly StoredEvent[] }) {
  return html`<section class="gear-section" aria-label="Agents">
    <h3 class="section-title">${icon(ICONS.bot, 14)} Agents</h3>
    <ul class="gear-list">${staffingRows(project, events).map((row) => row._tag === 'Unstaffed'
      ? html`<li class="gear-item" key=${row.role.key}>
        <div class="gear-item-head"><strong>${row.role.name}</strong><span class="chip">${row.role._tag}</span></div>
        <p class="muted">No staff serves this role yet.</p>
      </li>`
      : html`<${AgentItem} project=${project} row=${row} />`)}</ul>
  </section>`
}

type StaffedRow = Extract<StaffingRow, { _tag: 'Staffed' }>

function AgentItem({ project, row }: { readonly project: Project; readonly row: StaffedRow }) {
  const subscription = subscriptionOf(project, row.staff)
  return html`<li class="gear-item" key=${row.role.key}>
    <div class="gear-item-head"><strong>${row.staff.name}</strong>
      <span class="chip">${row.staff.model}</span><span class="muted">${row.role.name} · ${row.role._tag}</span></div>
    <div class="kv"><span class="k">Session</span><span class="v">${sessionOf(row.session)}</span></div>
    <div class="kv"><span class="k">Launch</span><span class="v"><code class="gear-launch">${row.staff.launch}</code></span></div>
    <div class="kv"><span class="k">Capacity</span><span class="v">${capacityWords(row.capacity).join(' · ')}</span></div>
    <div class="kv"><span class="k">Subagents</span><span class="v">${row.staff.subagents}</span></div>
    <div class="kv"><span class="k">Subscription</span><span class="v">${subscription
      ? `${subscription.provider} ${subscription.plan} · ${subscription.account}` : 'None'}</span></div>
    <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(row.estimate)}</span></div>
    <div class="muted">roles · ${row.staff.roles.map((key) => roleOf(project, key)?.name ?? key).join(', ')}</div>
    <p class="muted">why · ${row.staff.why}</p>
  </li>`
}

export function Gear({ project, events, submit, markerFiles, theme, flipTheme, sound, flipSound, openDirection, onClose }: {
  readonly project: ScreenProps['project']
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
  return html`<${Modal} title=${Name.make('Settings')} kind=${Name.make('gear wide')} onClose=${onClose}
    headingAside=${html`<span class="heading-mark" aria-hidden="true">${icon(ICONS.gear, 18)}</span>`}>
    <p class="modal-note">The project's own facts, read from the journal. There is no settings file: a
      staff's launch command and subscription are on the Agents tab, and staffing, roles and directions
      change through proposals. Theme and sound are this browser's preferences.</p>
    <div class="gear-facts" aria-label="Project facts">
      <div class="kv"><span class="k">Owner</span><span class="v">${project.owner.name}</span></div>
      <div class="kv"><span class="k">Phase</span><span class="v">${phaseWords(project.phase)}</span></div>
      <div class="kv"><span class="k">Read</span><span class="v">${project.read}</span></div>
      <div class="kv"><span class="k">Staffing</span><span class="v">${project.staffing._tag}</span></div>
    </div>
    <div class="tabs" role="tablist" aria-label="Settings sections">
      ${TABS.map(({ id, label, mark }) => html`<button class="tab" role="tab" key=${id}
        aria-selected=${tab === id} onClick=${() => setTab(id)}>${mark}${label}</button>`)}
    </div>
    <div class="gear-body">
      ${tab === 'settings' ? html`<${SettingsTab} project=${project} events=${events} submit=${submit}
        markerFiles=${markerFiles} theme=${theme} flipTheme=${flipTheme} sound=${sound} flipSound=${flipSound} />`
        : tab === 'directions' ? html`<${Directions} project=${project} openDirection=${openDirection} />`
          : html`<${Agents} project=${project} events=${events} />`}
    </div>
  <//>`
}
