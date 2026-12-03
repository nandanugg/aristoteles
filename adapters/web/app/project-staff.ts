import { html } from 'htm/preact'
import { staffingRows, subscriptionsOf, type StaffingRow } from '../../../core/derived/project/staff-rows.ts'
import { estimateWords, usageEstimate } from '../../../core/derived/project/usage.ts'
import { hostReviewQueue, hostRunningGroups, hostTaskGroups } from '../../../core/state/host-review.ts'
import { capacityWords, paneAddress, rowRoleWords, sessionStatusClass, taskRoleName } from './model.ts'
import {
  taskMembership, taskRole, type Project, type Role, type StaffSession, type Task,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { StaffWaitChip, WaitReasonChip } from './project-reasons.ts'

function SessionStatus({ session }: { readonly session: StaffSession }) {
  const pane = paneAddress(session)
  return html`<span class=${`status ${sessionStatusClass(session)}`}>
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
      ${pane === undefined ? null : html`<button class="btn small" data-terminal-for=${session.key}
        onClick=${() => openTerminal(session.key)}>Open the terminal</button>`}
    </li>`
  })}</ul>`
}

// The tasks the role is assigned to work now; an unstaffed role still owns them and shows why
// they wait, so a role without staff cannot hide its queue. A replaced task is history and does
// not stay on the role card as if it were current.
const tasksOf = (project: Project, role: Role): readonly Task[] =>
  [...project.tasks.values()].filter((task) =>
    taskRole(task) === role.key && taskMembership(project, task) === 'Current')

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
// estimate (or No estimate), its capacity, its current session and pane, and its tasks. W8's staff
// chip names the condition that holds the staff's work (no session, paused, or a full slot); the
// task rows keep their own reason chips.
function StaffRoleCard({ project, row }: {
  readonly project: Project
  readonly row: StaffingRow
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
        <${StaffWaitChip} project=${project} staff=${row.staff} />
      `}
      <div class="staff-label">Tasks</div>
      <${RoleTasks} project=${project} role=${role} />
    </div>
  </article>`
}

const queueState = (entry: ReturnType<typeof hostReviewQueue>[number]): string => {
  const assigned = entry._tag === 'Task'
    ? entry.task.phase._tag === 'Reviewing' && entry.task.phase.assignment._tag === 'Assigned'
    : entry.proposal.phase._tag === 'Reviewing' && entry.proposal.phase.assignment._tag === 'Assigned'
  return assigned ? 'Running' : 'Waiting'
}

const queueLinks = (entry: ReturnType<typeof hostReviewQueue>[number]): string =>
  `previous ${entry.previous ?? 'none'} · next ${entry.next ?? 'none'}`

// The host's queue is one ordered list of task groups and proposals, oldest place first, in
// the engine's own order. Each row shows the positions on either side so a rank is read from
// the queue, not from a task's wait reason.
export function ReviewQueue({ project }: { readonly project: Project }) {
  const queue = hostReviewQueue(project)
  if (!queue.length) return html`<p class="muted">No review waits.</p>`
  return html`<ol class="staff-queue" aria-label="Review queue">
    ${queue.map((entry, index) => entry._tag === 'Task'
      ? html`<li key=${entry.task.key} data-queue-entry=${entry.task.key}
          data-previous=${entry.previous === null ? '' : String(entry.previous)}
          data-next=${entry.next === null ? '' : String(entry.next)}>
          <span class="staff-queue-position">#${index + 1}</span>
          <span class=${`chip state-${queueState(entry).toLowerCase()}`}>${queueState(entry)}</span>
          <span class="staff-task-name" title=${entry.task.goal}>${entry.task.name}</span>
          <span class="for">${taskRoleName(project, entry.task)}</span>
          <span class="muted">${queueLinks(entry)}</span>
        </li>`
      : html`<li key=${entry.proposal.key} data-queue-entry=${entry.proposal.key}
          data-previous=${entry.previous === null ? '' : String(entry.previous)}
          data-next=${entry.next === null ? '' : String(entry.next)}>
          <span class="staff-queue-position">#${index + 1}</span>
          <span class=${`chip state-${queueState(entry).toLowerCase()}`}>${queueState(entry)}</span>
          <span class="staff-task-name">${entry.proposal.value._tag} proposal</span>
          <span class="for">${entry.proposal.subject._tag}</span>
          <span class="muted">${queueLinks(entry)}</span>
        </li>`)}
  </ol>`
}

// hostTaskGroups owns the waiting half; it keeps only tasks whose reviewer staff has no
// subagents (core/state/host-review's `hosted`). The running half is the same derivation over
// assigned reviews, each cohort listed once by its head.
// A group's place in the host's review queue: the same #n the Review queue list prints. The
// assignment's queuedIn is an event number, not a place, so it stays only in the React key.
// A running group keeps its place because it still holds the host slot.
const queuePlaces = (project: Project): ReadonlyMap<string, number> =>
  new Map(hostReviewQueue(project).flatMap((entry, index) =>
    entry._tag === 'Task' ? [[entry.task.key, index + 1] as const] : []))

export function ReviewGroupCards({ project }: { readonly project: Project }) {
  const waiting = hostTaskGroups(project)
  const places = queuePlaces(project)
  const running = hostRunningGroups(project).map((group) => {
    const phase = group.head.phase
    if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') return null
    const actor = project.sessions.get(phase.assignment.actor.key)?.staff.name ?? phase.assignment.actor.key
    const place = places.get(group.head.key)
    return html`<li class="staff-group" data-state="Running"
      key=${actor + '@' + group.position}>
      <div class="staff-group-head">
        ${place === undefined ? null : html`<span class="staff-group-position">#${place}</span>`}
        <span class="chip state-running">Running</span>
      </div>
      <p class="for" title=${actor}>${actor}</p>
      <ol class="staff-group-members">
        ${group.members.map((member) => html`<li key=${member.key} title=${member.goal}>${member.name}</li>`)}
      </ol>
    </li>`
  })
  if (!waiting.length && !running.length) return html`<p class="muted">No task group yet.</p>`
  return html`<ul class="staff-groups" aria-label="Task groups">
    ${waiting.map((group) => {
      const place = places.get(group.head.key)
      return html`<li class="staff-group" data-state="Waiting" key=${'waiting@' + group.position}>
        <div class="staff-group-head">
          ${place === undefined ? null : html`<span class="staff-group-position">#${place}</span>`}
          <span class="chip state-waiting">Waiting</span>
        </div>
        <ol class="staff-group-members">
          ${group.members.map((task) => html`<li key=${task.key} title=${task.goal}>${task.name}</li>`)}
        </ol>
      </li>`
    })}
    ${running}
  </ul>`
}

// Every project role once, its staff and subscription estimate, its session, the host's review
// queue and task groups, every session the journal holds, and the plan's subscriptions.
export function StaffView({ project, events, openTerminal }: ScreenProps) {
  const rows = staffingRows(project, events)
  const subscriptions = subscriptionsOf(project)
  return html`<div class="staff-stage">
    <section class="staff-grid" aria-label="Roles">
      ${rows.map((row) => html`<${StaffRoleCard} key=${row.role.key} project=${project} row=${row} />`)}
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
            <span class="muted"> · ${subscription.account} · ${estimateWords(usageEstimate(project, subscription, events))}</span>
          </p>`) : html`<p class="muted">No subscription yet.</p>`}
        </div></article>
      </section>
    </aside>
  </div>`
}
