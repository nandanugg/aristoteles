import { html } from 'htm/preact'
import {
  capacityWords, estimateWords, hostReviewQueue, hostTaskGroups, reviewCohort, rowRoleWords,
  staffingRows, subscriptionsOf, taskRoleName, type StaffingRow,
} from './model.ts'
import {
  EventNumber, taskRole, type Of, type Project, type Role, type StaffSession, type Task,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { WaitReasonChip } from './project-reasons.ts'

const STAFF_CSS = `.staff-stage > aside { display: grid; gap: 1rem; min-width: 0; }
.staff-stage .staff-queue, .staff-stage .staff-groups, .staff-stage .staff-sessions { display: grid; gap: .55rem; margin: 0; padding: 0; list-style: none; }
.staff-stage .staff-queue li { display: grid; grid-template-columns: 2rem minmax(0, 1fr) auto; align-items: center; gap: .55rem; padding: .45rem 0; border-bottom: 1px solid var(--line); }
.staff-stage .staff-task-name { min-width: 0; overflow-wrap: anywhere; }
.staff-stage .staff-queue-position, .staff-stage .staff-group-position { color: var(--muted); font-size: .76rem; }
.staff-stage .staff-queue .for, .staff-stage .for { color: var(--muted); font-size: .76rem; }
.staff-stage .staff-sessions li { display: grid; grid-template-columns: minmax(0,1fr) auto auto; align-items: center; gap: .55rem; padding: .5rem 0; border-top: 1px solid var(--line); }
.staff-stage .staff-group { padding: .65rem; border: 1px solid var(--line); border-radius: .6rem; }
.staff-stage .staff-group-head { display: flex; justify-content: space-between; gap: .5rem; }
.staff-stage .staff-group-members { margin: .5rem 0 0; padding-left: 1.2rem; font-size: .85rem; }
@media (max-width: 760px) { .staff-stage .staff-sessions li { grid-template-columns: minmax(0,1fr) auto; } .staff-stage .staff-sessions .btn { grid-column: 1 / -1; } }`

const paneAddress = (session: StaffSession) =>
  session._tag === 'Live' || session._tag === 'Paused' ? session.pane.address : undefined

function SessionStatus({ session }: { readonly session: StaffSession }) {
  const pane = paneAddress(session)
  return html`<span class=${`status ${session._tag === 'Live' ? 'run' : session._tag === 'Paused' ? 'waits' : session._tag === 'Starting' ? 'starting' : 'closed'}`}>
    ${session._tag}${pane === undefined ? '' : ` · pane ${pane}`}</span>`
}

function SessionList({ project, openTerminal }: { readonly project: Project; readonly openTerminal: ScreenProps['openTerminal'] }) {
  const sessions = [...project.sessions.values()].sort((left, right) => Number(right.startedIn) - Number(left.startedIn))
  if (!sessions.length) return html`<p class="muted">No staff session yet.</p>`
  return html`<ul class="staff-sessions">${sessions.map((session) => {
    const pane = paneAddress(session)
    return html`<li key=${session.key}>
      <div><strong>${session.staff.name}</strong><span class="muted"> · ${session.staff.roles.map((key) => project.roles.get(key)?.name ?? key).join(', ')}</span></div>
      <${SessionStatus} session=${session} />
      ${pane === undefined ? null : html`<button class="btn" onClick=${() => openTerminal(session.key)}>Open pane</button>`}
    </li>`
  })}</ul>`
}

// The tasks the role is assigned to work; an unstaffed role still owns them and shows why they
// wait, so a role without staff cannot hide its queue.
const tasksOf = (project: Project, role: Role): readonly Task[] =>
  [...project.tasks.values()].filter((task) => taskRole(task) === role.key)

function RoleTasks({ project, role }: { readonly project: Project; readonly role: Role }) {
  const tasks = tasksOf(project, role)
  if (!tasks.length) return html`<p class="muted">No task yet.</p>`
  return html`<ul class="staff-tasks" aria-label=${`Tasks of ${role.name}`}>
    ${tasks.map((task) => html`<li key=${task.key}>
      <span class="staff-task-name" title=${task.goal}>${task.name}</span>
      <${WaitReasonChip} project=${project} task=${task} />
    </li>`)}
  </ul>`
}

// One role, once: its staff and that staff's model, launch and assigned roles, the subscription's
// estimate (or No estimate), its capacity, its current session and pane, and its tasks.
function RoleCard({ project, row, openTerminal }: {
  readonly project: Project
  readonly row: StaffingRow
  readonly openTerminal: ScreenProps['openTerminal']
}) {
  const { role } = row
  const session = row._tag === 'Staffed' && row.session._tag === 'Session' ? row.session.session : undefined
  const pane = session === undefined ? undefined : paneAddress(session)
  return html`<article class="card role-card" aria-label=${`Role ${role.name}`}>
    <div class="card-head">
      <span class="role-mark">${role.name.slice(0, 1)}</span>
      <span class="role-name">${role.name}</span>
      <span class="tags">${role._tag}</span>
    </div>
    <div class="card-body">
      ${row._tag === 'Unstaffed' ? html`
        <div class="kv"><span class="k">Staff</span><span class="v muted">No staff yet</span></div>
        <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(undefined)}</span></div>`
        : html`
        <div class="kv"><span class="k">Staff</span><span class="v" title=${row.staff.name}>${row.staff.name}</span></div>
        <div class="kv"><span class="k">Model</span><span class="v">${row.staff.model}</span></div>
        <div class="kv"><span class="k">Launch</span><span class="v" title=${row.staff.launch}>${row.staff.launch}</span></div>
        <div class="kv"><span class="k">Subagents</span><span class="v">${row.staff.subagents}</span></div>
        <div class="kv"><span class="k">Roles</span><span class="v" title=${rowRoleWords(project, row).join(', ')}>
          ${rowRoleWords(project, row).length ? rowRoleWords(project, row).join(', ') : '—'}</span></div>
        <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(row.estimate)}</span></div>
        <div class="kv"><span class="k">Capacity</span><span class="v">${capacityWords(row.capacity).join(' · ')}</span></div>
        <div class="kv"><span class="k">Session</span><span class="v">
          ${session === undefined ? html`<span class="muted">No session yet</span>`
            : html`<${SessionStatus} session=${session} />`}</span></div>
        ${pane === undefined ? null : html`<div class="kv"><span class="k">Pane</span>
          <span class="v" title=${pane}>${pane}</span></div>`}
      `}
      <div class="staff-label">Tasks</div>
      <${RoleTasks} project=${project} role=${role} />
      ${session === undefined || pane === undefined ? null
        : html`<button class="btn wide" onClick=${() => openTerminal(session.key)}>Open the terminal</button>`}
    </div>
  </article>`
}

// The host's queue is one FIFO of task heads and proposals, in the engine's own order.
function ReviewQueue({ project }: { readonly project: Project }) {
  const queue = hostReviewQueue(project)
  if (!queue.length) return html`<p class="muted">No review waits.</p>`
  return html`<ol class="staff-queue" aria-label="Review queue">
    ${queue.map((entry, index) => entry._tag === 'Task'
      ? html`<li key=${entry.task.key}>
          <span class="staff-queue-position">#${index + 1}</span>
          <span class="staff-task-name" title=${entry.task.goal}>${entry.task.name}</span>
          <span class="for">${taskRoleName(project, entry.task)}</span>
        </li>`
      : html`<li key=${entry.proposal.key}>
          <span class="staff-queue-position">#${index + 1}</span>
          <span class="staff-task-name">${entry.proposal.value._tag} proposal</span>
          <span class="for">${entry.proposal.subject._tag}</span>
        </li>`)}
  </ol>`
}

// A waiting group is the hostTaskGroups derivation; a running one is the cohort the assigned
// review opened, read through reviewCohort so every member of one fresh review stays together.
type ReviewGroup =
  | { readonly _tag: 'Waiting'; readonly position: Of<typeof EventNumber>; readonly members: readonly Task[] }
  | {
    readonly _tag: 'Running'; readonly position: Of<typeof EventNumber>
    readonly actor: string; readonly members: readonly Task[]
  }

const runningGroups = (project: Project): readonly ReviewGroup[] => {
  const seen = new Set<string>()
  const groups: ReviewGroup[] = []
  for (const task of project.tasks.values()) {
    const { phase } = task
    if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') continue
    const id = phase.assignment.actor.key + '@' + phase.assignment.queuedIn
    if (seen.has(id)) continue
    seen.add(id)
    const members = reviewCohort(project, task.key)
    if (!members.length) continue
    groups.push({
      _tag: 'Running',
      position: phase.assignment.queuedIn,
      members,
      actor: project.sessions.get(phase.assignment.actor.key)?.staff.name ?? phase.assignment.actor.key,
    })
  }
  return groups
}

const reviewGroups = (project: Project): readonly ReviewGroup[] => [
  ...hostTaskGroups(project).map(({ position, members }): ReviewGroup =>
    ({ _tag: 'Waiting', position, members })),
  ...runningGroups(project),
].sort((left, right) => Number(left.position) - Number(right.position))

function ReviewGroupCards({ project }: { readonly project: Project }) {
  const groups = reviewGroups(project)
  if (!groups.length) return html`<p class="muted">No task group yet.</p>`
  return html`<ul class="staff-groups" aria-label="Task groups">
    ${groups.map((group) => html`<li class="staff-group" data-state=${group._tag}
      key=${group._tag === 'Running' ? group.actor + '@' + group.position : 'waiting@' + group.position}>
      <div class="staff-group-head">
        <span class="staff-group-position">position ${group.position}</span>
        <span class=${`chip state-${group._tag.toLowerCase()}`}>${group._tag}</span>
      </div>
      ${group._tag === 'Running' ? html`<p class="for" title=${group.actor}>${group.actor}</p>` : null}
      <ol class="staff-group-members">
        ${group.members.map((task) => html`<li key=${task.key} title=${task.goal}>${task.name}</li>`)}
      </ol>
    </li>`)}
  </ul>`
}

// Every project role once, its staff and subscription estimate, its session, the host's review
// queue and task groups, every session the journal holds, and the plan's subscriptions.
export function StaffView({ project, openTerminal }: ScreenProps) {
  const rows = staffingRows(project)
  const subscriptions = subscriptionsOf(project)
  return html`<div class="staff-stage">
    <style>${STAFF_CSS}</style>
    <section class="staff-grid" aria-label="Roles">
      ${rows.map((row) => html`<${RoleCard} key=${row.role.key} project=${project} row=${row}
        openTerminal=${openTerminal} />`)}
    </section>
    <aside class="staff-side">
      <section aria-label="Sessions">
        <h2 class="col-title">Sessions</h2>
        <article class="card"><div class="card-body">
          <${SessionList} project=${project} openTerminal=${openTerminal} />
        </div></article>
      </section>
      <section aria-label="Review queue">
        <h2 class="col-title">Review queue</h2>
        <article class="card"><div class="card-body"><${ReviewQueue} project=${project} /></div></article>
      </section>
      <section aria-label="Task groups">
        <h2 class="col-title">Task groups</h2>
        <article class="card"><div class="card-body"><${ReviewGroupCards} project=${project} /></div></article>
      </section>
      <section aria-label="Subscriptions">
        <h2 class="col-title">Subscriptions</h2>
        <article class="card"><div class="card-body">
          ${subscriptions.length ? subscriptions.map((subscription) => html`<p class="staff-subscription"
            key=${subscription.key}><strong>${subscription.provider} ${subscription.plan}</strong>
            <span class="muted"> · ${subscription.account} · ${estimateWords(subscription.estimate)}</span>
          </p>`) : html`<p class="muted">No subscription yet.</p>`}
        </div></article>
      </section>
    </aside>
  </div>`
}

export const staffRowCount = (project: Project) => staffingRows(project).length
