import { html } from 'htm/preact'
import { staffCheckOpen, staffingRows, subscriptionsOf, type StaffingRow } from '../../../core/derived/project/staff-rows.ts'
import { estimateWords, usageEstimate } from '../../../core/derived/project/usage.ts'
import { hostReviewQueue, hostRunningGroups, hostTaskGroups } from '../../../core/state/host-review.ts'
import { addressWords, capacityWords, roleKindWords, roleModel, rowRoleWords, sessionStatusClass, subagentsWords, threadHref } from './model.ts'
import { roleIcon } from './role-icon.ts'
import { queuePosition, reviewQueueDetail, reviewQueueOwn, reviewQueueRows, reviewQueueState, sessionWorkWords, staffCheckStatusWords, summaryWords, threadNotStopped } from '../../words/project.ts'
import {
  hostRole, roleOf, runnerId, staffOf, staffOfSession, taskMembership, taskRole, type Project, type Role, type Staff, type StaffSession, type StoredEvent, type Task,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { staffWaitChip, waitReasonChip } from './project-reasons.ts'

function SessionStatus({ session }: {
  readonly session: StaffSession
}) {
  const where = session._tag === 'Live' || session._tag === 'Paused' ? ' · ' + addressWords(session.address) : ''
  return html`<span class=${`status ${sessionStatusClass(session)}`}>
    ${session._tag}${where}</span>`
}
export const sessionStatus = (props: Parameters<typeof SessionStatus>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${SessionStatus} ...${props} key=${key} />`

// A staff member's check status as a pill: green Ready only when all five check facts are
// recorded, yellow with the recorded count otherwise. The facts are the stored trial/opening
// checks unioned with the staff's Session check events; staff always have at least one check,
// so there is no zero state. The open checks are named on hover; there is no red state.
function StaffCheckPill({ project, events, staff }: {
  readonly project: Project
  readonly events: readonly StoredEvent[]
  readonly staff: Staff
}) {
  const open = staffCheckOpen(project, events, staff.key)
  const ready = open.length === 0
  const title = ready
    ? 'All five checks recorded'
    : `Open checks: ${open.map(({ _tag }) => _tag).join(', ')}`
  return html`<span class=${`chip staff-check ${ready ? 'ready' : 'partial'}`} title=${title}>
    ${String(staffCheckStatusWords(project, events, staff))}</span>`
}
export const staffCheckPill = (props: Parameters<typeof StaffCheckPill>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffCheckPill} ...${props} key=${key} />`

function SessionControl({ session, openTerminal }: {
  readonly session: StaffSession
  readonly openTerminal: ScreenProps['openTerminal']
}): ReturnType<typeof html> | null {
  switch (session._tag) {
    case 'Starting':
    case 'Ended': return null
    case 'Live':
    case 'Paused':
      switch (session.address._tag) {
        case 'Pane': return html`<button class="btn small" data-terminal-for=${session.key}
          onClick=${() => openTerminal(session.key)}>Open the terminal</button>`
        case 'Thread': return html`<a class="btn small" data-thread-for=${session.key}
          data-thread-id=${runnerId(session.address)} href=${threadHref(runnerId(session.address))}
          >Open in T3 Code</a>`
        default: return session.address
      }
    default: return session
  }
}

function SessionList({ project, history, events, openTerminal }: {
  readonly project: Project
  readonly history: ScreenProps['history']
  readonly events: readonly StoredEvent[]
  readonly openTerminal: ScreenProps['openTerminal']
}) {
  const sessions = [...project.sessions.values()].sort((left, right) => Number(right.startedIn) - Number(left.startedIn))
  if (!sessions.length) return html`<p class="muted">No staff session yet.</p>`
  return html`<ul class="staff-sessions">${sessions.map((session) => {
    const staff = staffOfSession(project, session)
    const thread = session._tag === 'Live' || session._tag === 'Paused' ? session.address._tag === 'Thread' : false
    const work = thread && (session._tag === 'Live' || session._tag === 'Paused')
      ? sessionWorkWords(project, session) : null
    const stopping = thread && (session._tag === 'Live' || session._tag === 'Paused')
      ? threadNotStopped(project, history.guidance, session, events, Date.now()) : null
    return html`<li key=${session.key}>
      <div><strong>${staff?.name ?? session.staff}</strong><span class="muted"> · ${(staff?.roles ?? []).map((key) => roleOf(project.roles, key)?.name ?? key).join(', ')}</span></div>
      ${staff === undefined ? null : staffCheckPill({ project, events, staff })}
      ${sessionStatus({ session })}
      ${work === null ? null : html`<div class="session-work">${work}</div>`}
      ${SessionControl({ session, openTerminal })}
      ${stopping === null ? null : html`<div class="thread-not-stopped">${stopping}
        <a href=${threadHref(runnerId((session as Extract<StaffSession, { _tag: 'Live' | 'Paused' }>).address))}>Open in T3 Code</a></div>`}
    </li>`
  })}</ul>`
}
export const sessionList = (props: Parameters<typeof SessionList>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${SessionList} ...${props} key=${key} />`

// The tasks the role is assigned to work now; an unstaffed role still owns them and shows why
// they wait, so a role without staff cannot hide its queue. A replaced task is history and does
// not stay on the role card as if it were current.
const tasksOf = (project: Project, role: Role): readonly Task[] =>
  [...project.tasks.values()].filter((task) =>
    taskRole(task) === role.key && taskMembership(project, task) === 'Current')

function RoleTasks({ project, role, events }: {
  readonly project: Project
  readonly role: Role
  readonly events: readonly StoredEvent[]
}) {
  const tasks = tasksOf(project, role)
  if (!tasks.length) return html`<p class="muted">No task yet.</p>`
  return html`<ul class="staff-tasks" aria-label=${`Tasks of ${role.name}`}>
    ${tasks.map((task) => html`<li key=${task.key}>
      <span class="staff-task-name" title=${summaryWords(task.summary)}>${task.name}</span>
      ${waitReasonChip({ project, task, events })}
    </li>`)}
  </ul>`
}
export const roleTasks = (props: Parameters<typeof RoleTasks>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RoleTasks} ...${props} key=${key} />`

// One session address row: a pane keeps its terminal word, a thread names its T3 Code thread.
// A third address tag fails the build in the default branch.
function SessionAddressRow({ session }: {
  readonly session: StaffSession
}): ReturnType<typeof html> | null {
  switch (session._tag) {
    case 'Starting':
    case 'Ended': return null
    case 'Live':
    case 'Paused':
      switch (session.address._tag) {
        case 'Pane': return html`<div class="kv"><span class="k">Pane</span>
          <span class="v" title=${session.address.id}>${session.address.id}</span></div>`
        case 'Thread': return html`<div class="kv"><span class="k">Thread</span>
          <span class="v" title=${runnerId(session.address)}><a href=${threadHref(runnerId(session.address))}>Open in T3 Code</a></span></div>`
        default: return session.address
      }
    default: return session
  }
}

// One role, once: its staff and that staff's model, launch and assigned roles, the subscription's
// estimate (or No estimate), its capacity, its current session and address, and its tasks. W8's staff
// chip names the condition that holds the staff's work (no session, paused, or a full slot); the
// task rows keep their own reason chips.
function StaffRoleCard({ project, row, events }: {
  readonly project: Project
  readonly row: StaffingRow
  readonly events: readonly StoredEvent[]
}) {
  const { role } = row
  const session = row._tag === 'Staffed' && row.session._tag === 'Session' ? row.session.session : undefined
  return html`<article class="card role-card" aria-label=${`Role ${role.name}`}>
    <div class="card-head">
      ${roleIcon({ icon: role.icon, name: role.name })}
      <span class="role-name">${role.name}</span>
      <span class="tags">${roleKindWords(project, role)}</span>
    </div>
    <div class="card-body">
      ${row._tag === 'Unstaffed' ? html`
        <div class="kv"><span class="k">Staff</span><span class="v muted">No staff yet</span></div>
        <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(undefined)}</span></div>`
        : html`
        <div class="kv"><span class="k">Staff</span><span class="v" title=${row.staff.name}>${row.staff.name}</span></div>
        <div class="kv"><span class="k">Checks</span><span class="v">${staffCheckPill({ project, events, staff: row.staff })}</span></div>
        <div class="kv"><span class="k">Model</span><span class="v">${roleModel(row.staff, role.key)}</span></div>
        <div class="kv"><span class="k">Launch</span><span class="v" title=${row.staff.launch}>${row.staff.launch}</span></div>
        <div class="kv"><span class="k">Custom instruction</span><span class="v">${row.staff.brief._tag === 'Present'
          ? row.staff.brief.text : 'None'}</span></div>
        <div class="kv"><span class="k">Subagents</span><span class="v">${subagentsWords(project, row.staff)}</span></div>
        <div class="kv"><span class="k">Roles</span><span class="v" title=${rowRoleWords(project, row).join(', ')}>
          ${rowRoleWords(project, row).length ? rowRoleWords(project, row).join(', ') : '—'}</span></div>
        <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(row.estimate)}</span></div>
        <div class="kv"><span class="k">Capacity</span><span class="v">${capacityWords(row.capacity).join(' · ')}</span></div>
        <div class="kv"><span class="k">Session</span><span class="v">
          ${session === undefined ? html`<span class="muted">No session yet</span>`
            : sessionStatus({ session })}</span></div>
        ${session === undefined ? null : SessionAddressRow({ session })}
        ${staffWaitChip({ project, staff: row.staff })}
      `}
      <div class="staff-label">Tasks</div>
      ${roleTasks({ project, role, events })}
    </div>
  </article>`
}
export const staffRoleCard = (props: Parameters<typeof StaffRoleCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffRoleCard} ...${props} key=${key} />`

// The host's queue is one ordered list of task groups and proposals, oldest place first, in
// the engine's own order. The rows are the words adapter's rows, so the page and `work wait`
// show the same rank, state, name, detail and own-work marker. The rank is the place; raw
// event numbers stay on the derived rows (B32) and are not shown. The queue belongs to the
// host, so the page names the host as the caller: a row the host only reviews is not marked.
function ReviewQueue({ project, you }: {
  readonly project: Project
  readonly you: Staff | undefined
}) {
  const rows = reviewQueueRows(project)
  if (!rows.length) return html`<p class="muted">No review waits.</p>`
  return html`<ol class="staff-queue" aria-label="Review queue">
    ${rows.map((row, index) => {
      const state = reviewQueueState(row)
      const name = row._tag === 'Task' ? row.task.name : `${row.proposal.subject.value._tag} proposal`
      const key = row._tag === 'Task' ? row.task.key : row.proposal.key
      return html`<li key=${key} data-queue-entry=${key}
        data-rank=${queuePosition(index)} data-state=${state}>
        <span class="staff-queue-position">#${queuePosition(index)}</span>
        <span class=${`chip state-${state.toLowerCase()}`}>${state}</span>
        <span class="staff-task-name">${name}</span>
        <span class="for">${reviewQueueDetail(project, row)}</span>
        ${reviewQueueOwn(project, row, you) ? html`<span class="you">${'<- you'}</span>` : null}
      </li>`
    })}
  </ol>`
}
export const reviewQueue = (props: Parameters<typeof ReviewQueue>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ReviewQueue} ...${props} key=${key} />`

// hostTaskGroups owns the waiting half; it keeps only tasks whose reviewer staff has no
// subagents (core/state/host-review's `hosted`). The running half is the same derivation over
// assigned reviews, each cohort listed once by its head.
// A group's place in the host's review queue: the same #n the Review queue list prints. The
// assignment's queuedIn is an event number, not a place, so it stays only in the React key.
// A running group keeps its place because it still holds the host slot.
const queuePlaces = (project: Project): ReadonlyMap<string, string> =>
  new Map(hostReviewQueue(project).flatMap((entry, index) =>
    entry._tag === 'Task' ? [[entry.task.key, queuePosition(index)] as const] : []))

function ReviewGroupCards({ project }: {
  readonly project: Project
}) {
  const waiting = hostTaskGroups(project)
  const places = queuePlaces(project)
  const running = hostRunningGroups(project).map((group) => {
    const phase = group.head.phase
    if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') return null
    const assignedSession = project.sessions.get(phase.assignment.actor.key)
    const actor = (assignedSession && staffOfSession(project, assignedSession)?.name) ?? phase.assignment.actor.key
    const place = places.get(group.head.key)
    return html`<li class="staff-group" data-state="Running"
      key=${actor + '@' + group.position}>
      <div class="staff-group-head">
        ${place === undefined ? null : html`<span class="staff-group-position">#${place}</span>`}
        <span class="chip state-running">Running</span>
      </div>
      <p class="for" title=${actor}>${actor}</p>
      <ol class="staff-group-members">
        ${group.members.map((member) => html`<li key=${member.key} title=${summaryWords(member.summary)}>${member.name}</li>`)}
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
          ${group.members.map((task) => html`<li key=${task.key} title=${summaryWords(task.summary)}>${task.name}</li>`)}
        </ol>
      </li>`
    })}
    ${running}
  </ul>`
}
export const reviewGroupCards = (props: Parameters<typeof ReviewGroupCards>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ReviewGroupCards} ...${props} key=${key} />`

// Every project role once, its staff and subscription estimate, its session, the host's review
// queue and task groups, every session the journal holds, and the plan's subscriptions.
function StaffView({ project, history, events, openTerminal }: Pick<ScreenProps, 'project' | 'history' | 'events' | 'openTerminal'>) {
  const rows = staffingRows(project, events)
  const subscriptions = subscriptionsOf(project)
  const host = staffOf(project, hostRole(project).key)
  return html`<div class="staff-stage">
    <section class="staff-grid" aria-label="Roles">
      ${rows.map((row) => staffRoleCard({ project, row, events }, row.role.key))}
    </section>
    <aside class="staff-side">
      <section aria-label="Sessions">
        <h2 class="col-title">Sessions</h2>
        <article class="card"><div class="card-body">
          ${sessionList({ project, history, events, openTerminal })}
        </div></article>
      </section>
      <section aria-label="Review queue">
        <h2 class="col-title">Review queue</h2>
        <article class="card"><div class="card-body">${reviewQueue({ project, you: host })}</div></article>
      </section>
      <section aria-label="Task groups">
        <h2 class="col-title">Task groups</h2>
        <article class="card"><div class="card-body">${reviewGroupCards({ project })}</div></article>
      </section>
      <section aria-label="Subscriptions">
        <h2 class="col-title">Subscriptions</h2>
        <article class="card"><div class="card-body">
          ${subscriptions.length ? subscriptions.map((subscription) => html`<p class="staff-subscription"
            key=${subscription.key}><strong>${subscription.plan} · ${subscription.account}</strong>
            <span class="muted"> · ${estimateWords(usageEstimate(project, subscription, events))}</span>
          </p>`) : html`<p class="muted">No subscription yet.</p>`}
        </div></article>
      </section>
    </aside>
  </div>`
}
export const staffView = (props: Parameters<typeof StaffView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffView} ...${props} key=${key} />`
