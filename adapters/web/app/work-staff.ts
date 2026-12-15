// The work page's staff sidebar (P8/W5/W8): one card per project staff member, host first,
// showing the tasks the staff or its subagents hold now, its watch/thread link, and the slots
// for usage and down warnings. View only: the only controls are Watch (a pane) and opening a
// task when the shell passes openTask. Nothing here is stored or journaled.
import { html } from 'htm/preact'
import type { ComponentChildren } from 'preact'
import type { History } from '../../../core/state/history.ts'
import {
  Address, Words, hostRole, latestSession, projectStaff, roleOf, runnerId, staffModelForRole,
  staffOfSession, taskReviewer, taskRole,
} from '../../../core/schema/project.ts'
import type {
  ModelName, Name, Of, Project, RoleKey, Staff, StaffSession, StaffSessionKey, StoredEvent, Task, TaskKey,
} from '../../../core/schema/project.ts'
import {
  staffDownWords, staffIdleWords, staffOpenThreadLabel, staffPanelLabel, staffSubagentWords,
  staffThreadSeparator, staffThreadWords, staffTitleEllipsis, staffUsageUnreadableWords, staffWatchLabel, threadHref,
} from '../../words/project.ts'

// A thread read the shell fetched through readThreadNames (W5): the live name or null, and
// the page's link (the live T3 link or the address fallback), keyed by its staff session.
// The shape matches the server's ThreadRead locally so this browser module imports no server code.
type ThreadReads = ReadonlyMap<Of<typeof StaffSessionKey>, Readonly<{
  readonly name: Of<typeof Name> | null
  readonly href: string
}>>

type StaffTaskRow = Readonly<{
  readonly key: Of<typeof TaskKey>
  readonly task: Task
  readonly title: Of<typeof Name>
  readonly short: Of<typeof Words>
  readonly role: Of<typeof RoleKey>
  readonly roleName: Of<typeof Words>
}>

type StaffSubagentRow = StaffTaskRow & Readonly<{
  readonly model: Of<typeof ModelName>
}>

type StaffRow = Readonly<{
  readonly staff: Staff
  readonly roles: readonly Of<typeof RoleKey>[]
  readonly roleNames: readonly Of<typeof Words>[]
  readonly current: readonly StaffTaskRow[]
  readonly subagents: readonly StaffSubagentRow[]
  readonly session: StaffSession | undefined
}>

export const staffActive = (row: Pick<StaffRow, 'current' | 'subagents'>): boolean =>
  row.current.length > 0 || row.subagents.length > 0

type StaffRunnerView =
  | Readonly<{ readonly _tag: 'None' }>
  | Readonly<{ readonly _tag: 'Pane'; readonly key: Of<typeof StaffSessionKey> }>
  | Readonly<{
    readonly _tag: 'Thread'
    readonly key: Of<typeof StaffSessionKey>
    readonly name: Of<typeof Name> | null
    readonly label: Of<typeof Words>
    readonly href: Of<typeof Address.Web>
  }>

export const SHORT_TITLE_LENGTH = 18

export const shortTitle = (title: string, max = SHORT_TITLE_LENGTH): string =>
  title.length > max ? title.slice(0, Math.max(1, max - 1)) + staffTitleEllipsis : title

export const roleName = (project: Project, key: Of<typeof RoleKey>): Of<typeof Words> =>
  Words.make(roleOf(project.roles, key)?.name ?? key)

// A deterministic order: the staff member serving the host role first (P8's design), then
// the staffing plan's own order. Every staff in the plan appears, even with no session yet.
export const orderedStaff = (project: Project): readonly Staff[] => {
  const staff = projectStaff(project)
  const hostKey = hostRole(project).key
  const host = staff.find((member) => member.roles.includes(hostKey))
  return host === undefined ? staff : [host, ...staff.filter((member) => member.key !== host.key)]
}

export const staffRoleNames = (project: Project, staff: Staff): readonly Of<typeof Words>[] =>
  staff.roles.map((key) => roleName(project, key))

const actorStaff = (project: Project, key: Of<typeof StaffSessionKey>): Staff | undefined => {
  const session = project.sessions.get(key)
  return session === undefined ? undefined : staffOfSession(project, session)
}

const taskRow = (project: Project, task: Task, role: Of<typeof RoleKey>): StaffTaskRow => ({
  key: task.key,
  task,
  title: task.name,
  short: Words.make(shortTitle(String(task.name))),
  role,
  roleName: roleName(project, role),
})

// A staff member's current tasks and active subagent tasks. Current work is the session's
// own Working attempt (where Session) at the worker role, plus an assigned Reviewing task at
// the reviewer role (the assignment's actor session belongs to the staff). A Waiting review
// has no assigned session yet and stays in the review queue, not on the staff card.
//
// A subagent line is only a Working attempt whose `where` is Subagent and whose actor session
// belongs to this staff; a review assignment has no `where` (its actor is the reviewer staff's
// session), so assigned reviews stay in the current list. Subagent lines appear only when the
// staff has a Present subagents ability and only for tasks with an active subagent task (W8).
export const staffTasks = (project: Project, staff: Staff): Readonly<{
  readonly current: readonly StaffTaskRow[]
  readonly subagents: readonly StaffSubagentRow[]
}> => {
  const working: StaffTaskRow[] = []
  const reviews: StaffTaskRow[] = []
  const subagents: StaffSubagentRow[] = []
  const canSubagent = staff.subagents._tag === 'Present'
  for (const task of project.tasks.values()) {
    const phase = task.phase
    if (phase._tag === 'Working') {
      const owner = actorStaff(project, phase.attempt.actor.key)
      if (owner?.key !== staff.key) continue
      if (phase.attempt.where === 'Subagent') {
        if (!canSubagent) continue
        const role = taskRole(task)
        const row = taskRow(project, task, role)
        subagents.push({ ...row, model: staffModelForRole(staff, role) })
      } else {
        working.push(taskRow(project, task, taskRole(task)))
      }
      continue
    }
    if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') {
      const owner = actorStaff(project, phase.assignment.actor.key)
      if (owner?.key !== staff.key) continue
      reviews.push(taskRow(project, task, taskReviewer(task)))
    }
  }
  return { current: [...working, ...reviews], subagents }
}

export const staffRows = (project: Project): readonly StaffRow[] =>
  orderedStaff(project).map((staff) => {
    const { current, subagents } = staffTasks(project, staff)
    return {
      staff,
      roles: staff.roles,
      roleNames: staffRoleNames(project, staff),
      current,
      subagents,
      session: latestSession(project, staff),
    }
  })

// The runner line for the staff's latest session: Watch for a Live/Paused Pane, the live
// thread name and link for a Live/Paused Thread (falling back to the thread address and
// threadHref until the shell's read arrives). Starting or Ended sessions have no address.
export const staffRunnerView = (
  project: Project,
  staff: Staff,
  threads: ThreadReads,
): StaffRunnerView => {
  const session = latestSession(project, staff)
  if (session === undefined || (session._tag !== 'Live' && session._tag !== 'Paused')) return { _tag: 'None' }
  switch (session.address._tag) {
    case 'Pane':
      return { _tag: 'Pane', key: session.key }
    case 'Thread': {
      const id = runnerId(session.address)
      const read = threads.get(session.key)
      const name = read?.name ?? null
      return {
        _tag: 'Thread',
        key: session.key,
        name,
        label: Words.make(name === null ? String(id) : String(name)),
        href: Address.Web.make(read?.href ?? threadHref(id)),
      }
    }
    default:
      return session.address
  }
}

export const staffInitials = (staff: Pick<Staff, 'name'> | string): string => {
  const text = typeof staff === 'string' ? staff : String(staff.name)
  const words = text.trim().split(/[\s-]+/u).filter((word) => word !== '')
  const first = words[0]
  if (first === undefined) return ''
  return words.length > 1
    ? (first[0]! + words[1]![0]!).toUpperCase()
    : first.slice(0, 2).toUpperCase()
}

function TaskLink({ row, openTask }: {
  readonly row: StaffTaskRow
  readonly openTask: (key: Of<typeof TaskKey>) => void
}) {
  return html`<button type="button" class="linkbtn" title=${row.title} aria-label=${row.title}
    onClick=${() => openTask(row.key)}>${row.short}</button>`
}

function StaffCard({ project, row, threads, openTerminal, openTask, down, usage }: {
  readonly project: Project
  readonly row: StaffRow
  readonly threads: ThreadReads
  readonly openTerminal: (key: Of<typeof StaffSessionKey>) => void
  readonly openTask: (key: Of<typeof TaskKey>) => void
  readonly down: string | undefined
  readonly usage: ComponentChildren | null | undefined
}) {
  const { staff } = row
  const runner = staffRunnerView(project, staff, threads)
  const warning = down === undefined || down === '' ? null : staffDownWords(down)
  const warn = warning !== null
  const hasWork = staffActive(row)
  return html`<div class=${`sr2${warn ? ' warn' : ''}`} data-staff=${staff.key}>
    ${warning === null ? null : html`<p class="sw2">${warning}</p>`}
    <div class="srh">
      <span class="av2" aria-hidden="true">${staffInitials(staff)}</span>
      <h4><span class=${`dotlive${hasWork ? '' : ' idle'}`}></span>${staff.name}</h4>
      ${runner._tag === 'Pane'
        ? html`<button type="button" class="linkbtn" onClick=${() => openTerminal(runner.key)}>${staffWatchLabel}</button>`
        : null}
    </div>
    ${runner._tag === 'Thread'
      ? html`<p class="t3">${staffThreadWords} <b>${runner.label}</b>${staffThreadSeparator}<a href=${runner.href} data-thread-for=${runner.key}>${staffOpenThreadLabel}</a></p>`
      : null}
    <ul class="now">
      ${row.current.length === 0 && row.subagents.length === 0
        ? html`<li class="idle">${staffIdleWords}</li>`
        : html`
          ${row.current.map((task) => html`<li key=${task.key}>
            <span class="rlab">${task.roleName}</span>
            ${TaskLink({ row: task, openTask })}
          </li>`)}
          ${row.subagents.map((task) => html`<li class="sa" key=${task.key}>
            <span class="rlab">${task.roleName}</span>
            <span class="salab">${staffSubagentWords(String(task.model))}</span>
            ${TaskLink({ row: task, openTask })}
          </li>`)}
        `}
    </ul>
    ${usage === null || usage === undefined
      ? html`<p class="nm">${staffUsageUnreadableWords}</p>`
      : usage}
  </div>`
}

export const staffCard = (props: Parameters<typeof StaffCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffCard} ...${props} key=${key} />`

function WorkStaff({
  project, threads, openTerminal, openTask, downFor, usageFor,
}: {
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly threads: ThreadReads
  readonly openTerminal: (key: Of<typeof StaffSessionKey>) => void
  readonly openTask: (key: Of<typeof TaskKey>) => void
  readonly downFor: (staff: Staff) => string | undefined
  readonly usageFor: (staff: Staff) => ComponentChildren | null | undefined
}) {
  const rows = staffRows(project)
  return html`<section class="panel" aria-label=${staffPanelLabel}>
    <div class="sl">
      ${rows.map((row) => staffCard({
        project, row, threads, openTerminal, openTask,
        down: downFor(row.staff), usage: usageFor(row.staff),
      }, row.staff.key))}
    </div>
  </section>`
}

export const workStaff = (
  props: Parameters<typeof WorkStaff>[0],
  key?: string | number,
): ReturnType<typeof html> =>
  html`<${WorkStaff} ...${props} key=${key} />`
