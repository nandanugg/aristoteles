import { html } from 'htm/preact'
import { hostReviewQueue, taskWaitWords } from './model.ts'
import { roleOf, type Project, type StaffSession } from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { staffingRows, capacityWords, estimateWords, subscriptionsOf } from './model.ts'
import { WaitReasonChip } from './project-reasons.ts'

const sessionWords = (session: StaffSession) => {
  switch (session._tag) {
    case 'Starting': return 'Starting'
    case 'Live': return `Live · pane ${session.pane.address}`
    case 'Paused': return `Paused · pane ${session.pane.address}`
    case 'Ended': return 'Ended'
  }
}

const statusClass = (tag: StaffSession['_tag']) =>
  tag === 'Live' ? 'run' : tag === 'Paused' ? 'waits' : tag === 'Starting' ? 'starting' : 'closed'

// Every project role once, with the staff that serves it, its current session, its capacity,
// and the estimate its subscription carries (or the words No estimate).
export function StaffView({ project, openTerminal }: ScreenProps) {
  const rows = staffingRows(project)
  const queue = hostReviewQueue(project)
  const subscriptions = subscriptionsOf(project)
  return html`<div class="staff-stage">
    <section class="staff-grid" aria-label="Roles">
      ${rows.map((row) => {
        if (row._tag === 'Unstaffed') return html`<article class="card role-card" key=${row.role.key}>
          <div class="card-head"><span class="role-mark">${row.role.name.slice(0, 1)}</span>
            <span class="role-name">${row.role.name}</span><span class="tags">${row.role._tag}</span></div>
          <div class="card-body"><p class="muted">No staff serves this role yet.</p></div>
        </article>`
        const session = row.session
        const live = session._tag === 'Session' && (session.session._tag === 'Live' || session.session._tag === 'Paused')
        return html`<article class="card role-card" key=${row.role.key}>
          <div class="card-head"><span class="role-mark">${row.role.name.slice(0, 1)}</span>
            <span class="role-name">${row.role.name}</span>
            <span class="tags">${row.role._tag}</span></div>
          <div class="card-body">
            <div class="kv"><span class="k">Staff</span><span class="v">${row.staff.name}</span></div>
            <div class="kv"><span class="k">Model</span><span class="v">${row.staff.model}</span></div>
            <div class="kv"><span class="k">Subagents</span><span class="v">${row.staff.subagents}</span></div>
            <div class="kv"><span class="k">Session</span><span class="v">
              ${session._tag === 'NoSession' ? html`<span class="muted">No session yet</span>`
                : html`<span class=${`status ${statusClass(session.session._tag)}`}>${sessionWords(session.session)}</span>`}</span></div>
            <div class="kv"><span class="k">Capacity</span><span class="v">${capacityWords(row.capacity).join(' · ')}</span></div>
            <div class="kv"><span class="k">Estimate</span><span class="v">${estimateWords(row.estimate)}</span></div>
            <div class="muted">roles · ${row.staff.roles.map((key) => roleOf(project, key)?.name ?? key).join(', ')}</div>
            ${live && session._tag === 'Session'
              ? html`<button class="btn wide" onClick=${() => openTerminal(session.session.key)}>Open the terminal</button>` : null}
          </div>
        </article>`
      })}
    </section>
    <section class="staff-side" aria-label="Review queue">
      <h2 class="col-title">Review queue</h2>
      ${queue.length ? html`<ol class="pipe-cards">${queue.map((entry) => html`<li class="card" key=${entry._tag === 'Task' ? entry.task.key : entry.proposal.key}>
        <div class="card-head"><span class="status">${entry._tag}</span>
          <span class="tags">${entry._tag === 'Task' ? entry.task.key : entry.proposal.key}</span></div>
        <div class="card-body"><div class="now">${entry._tag === 'Task' ? entry.task.name : entry.proposal.value._tag}</div></div>
      </li>`)}</ol>` : html`<p class="muted">No review waits.</p>`}
      <h2 class="col-title">Subscriptions</h2>
      ${subscriptions.map((subscription) => html`<p key=${subscription.key}>
        <strong>${subscription.provider} ${subscription.plan}</strong> · ${subscription.account}
        · ${estimateWords(subscription.estimate)}</p>`)}
    </section>
    <section class="staff-side" aria-label="Why work waits">
      <h2 class="col-title">Why work waits</h2>
      <ul class="waits">${[...project.tasks.values()].flatMap((task) => {
        const words = taskWaitWords(project, task)
        return words.length ? [html`<li key=${task.key}><strong>${task.name}</strong> · <${WaitReasonChip} project=${project} task=${task} /></li>`] : []
      })}</ul>
    </section>
  </div>`
}

export const staffRowCount = (project: Project) => staffingRows(project).length
