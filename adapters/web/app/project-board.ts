import { DateTime, Result } from 'effect'
import { html } from 'htm/preact'
import { useState, useEffect } from 'preact/hooks'
import { ownerWaits, type OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import { rootTasks, taskChildren } from '../../../core/derived/project/task-tree.ts'
import { waitKind } from '../../../core/derived/project/wait-kind.ts'
import {
  roleOf, staffOf, taskRole, taskMembership,
  type Of, type Refusal, type StoredEvent, type Submission, type Task, type TaskKey, type Timestamp,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { actCard } from './project-act.ts'
import { fixReview, proposalCard } from './project-proposal.ts'
import { questionCard } from './project-question.ts'
import { taskControls, taskPanel, taskStateWords } from './task.ts'
import { kindWord, raiseLabel, waitKey } from './project-waits.ts'
import { waitReasonWords } from '../../words/project.ts'
import { summaryView } from './summary.ts'

// The staff who holds the task, with the role it serves. The row says both, so a name is always
// read with the role it sits in; the card's own `for` line says the same role.
const holderWords = (project: ScreenProps['project'], task: Task): string => {
  const role = taskRole(task)
  const staff = staffOf(project, role)
  return [staff?.name, roleOf(project.roles, role)?.name ?? role].filter((word) => word !== undefined).join(' · ')
}

// The B2 row: a task's own line, with its children folded under it. Clicking the line opens the
// one task panel below it; the panel is the same card the other screens draw (embedded: it adds
// no second head). Done parts stay, and a root whose parts are all Done counts them.
function TaskLine({ task, project, history, events, submit, selectedKey, onToggle }: {
  readonly task: Task
  readonly project: ScreenProps['project']
  readonly history: ScreenProps['history']
  readonly events: readonly StoredEvent[]
  readonly submit: ScreenProps['submit']
  readonly selectedKey: Of<typeof TaskKey> | null
  readonly onToggle: (key: Of<typeof TaskKey>) => void
}) {
  const children = taskChildren(project, task)
  const reason = waitReasonWords(project, task, events)
  const selected = selectedKey === task.key
  const allDone = children.length > 0 && children.every((child) => child.phase._tag === 'Done')
  const done = children.filter((child) => child.phase._tag === 'Done').length
  return html`<li class="task-node">
    <article class="card task task-line" aria-label=${task.name} id=${task.key}>
      <button type="button" class="task-open" aria-expanded=${selected}
        onClick=${() => onToggle(task.key)}>
        <span class="card-head"><strong class="task-title">${task.name}</strong>
          <span class=${`state ${task.phase._tag.toLowerCase()}`}>${taskStateWords(task.phase)}</span></span>
        <span class="desc">${summaryView({ summary: task.summary })}</span>
        <span class="for">${holderWords(project, task)}</span>
        ${reason ? html`<span class="wait-words">
          <span class="chip reason-chip">${reason.label}</span>
          <span class="muted">${reason.title}</span>
        </span>` : null}
        ${allDone ? html`<span class="done-count">${done}/${children.length} done</span>` : null}
      </button>
      ${selected ? taskPanel({ task, project, history, events, submit, embedded: true }) : null}
    </article>
    ${children.length > 0 ? html`<ol aria-label="Current task parts">${children.map((child) =>
      taskLine({ task: child, project, history, events, submit, selectedKey, onToggle }, child.key))}</ol>` : null}
  </li>`
}
export const taskLine = (props: Parameters<typeof TaskLine>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TaskLine} ...${props} key=${key} />`

function BoardView({ project, history, events, submit, openDirection }: Pick<ScreenProps,
  'project' | 'history' | 'events' | 'submit' | 'openDirection'>) {
  const [selectedKey, setSelectedKey] = useState<Of<typeof TaskKey> | null>(null)
  // The owner's list is the engine's own due list; the current clock lets a quiet, spent run
  // surface its Add budget step without waiting for another journal event.
  const [now, setNow] = useState<Of<typeof Timestamp>>(() => DateTime.makeUnsafe(Date.now()))
  useEffect(() => {
    const timer = setInterval(() => setNow(DateTime.makeUnsafe(Date.now())), 5_000)
    return () => clearInterval(timer)
  }, [])
  const waits = ownerWaits(project, project.owner, events, now, history)
  const roots = rootTasks(project)
  const replaced = [...project.tasks.values()].filter((task) => taskMembership(project, task) === 'Replaced')
  const answer = async (submission: Submission): Promise<Refusal | null> => {
    const reply = await submit(submission)
    return Result.isFailure(reply) ? reply.failure : null
  }
  const toggle = (key: Of<typeof TaskKey>) => setSelectedKey((current) => current === key ? null : key)
  const show = (key: Of<typeof TaskKey>) => {
    setSelectedKey(key)
    requestAnimationFrame(() => requestAnimationFrame(() =>
      document.getElementById(key)?.scrollIntoView({ block: 'start' })))
  }
  const taskWaits = (wait: OwnerWait) => {
    const task = wait.subject._tag === 'Task' ? wait.subject.task : undefined
    if (task === undefined) return null
    const label = raiseLabel(task)
    return html`<div class="turn-task">
      <div class="owed-words">
        ${label ? html`<p class="decision" title=${task.key}>${label}</p>`
          : html`<div class="owed-head">
            <span class=${`chip kind-${waitKind(wait).toLowerCase()}`}>${kindWord(waitKind(wait))}</span>
            <p class="decision" title=${task.key}>${task.name}</p>
          </div>`}
        <p class="muted">${summaryView({ summary: task.summary })}</p>
      </div>
      <div class="wait-acts">
        ${taskControls({ project, task, history, events, now, submit, compact: true })}
        <button class="btn" onClick=${() => show(task.key)}>Open the task</button>
      </div>
    </div>`
  }
  const row = (wait: OwnerWait) => html`<li class="owed turn-row" key=${waitKey(wait)}>
    ${wait.subject._tag === 'Project' ? html`
      <div class="owed-words"><span class="chip kind-activation">activation</span>
        <p class="decision">Review the activation files before starting work.</p></div>
      <div class="wait-acts"><a class="btn primary" href="#onboarding">Review the activation files</a></div>`
      : wait.subject._tag === 'Question' ? html`
        <div class="owed-head"><span class="chip kind-question">question</span></div>
        ${questionCard({ key: wait.subject.question.changedIn, question: wait.subject.question,
          owner: wait.subject.owner, project, read: project.read, submit: answer })}`
        : wait.subject._tag === 'Proposal' ? (wait.subject.proposal.subject._tag === 'Fix'
          ? fixReview({ proposal: wait.subject.proposal, project, guidance: history.guidance, read: project.read, submit })
          : proposalCard({ proposal: wait.subject.proposal, project, guidance: history.guidance, read: project.read, submit, openDirection }))
          : wait.subject._tag === 'Act' ? html`
            <div class="owed-head"><span class=${`chip kind-${waitKind(wait).toLowerCase()}`}>${kindWord(waitKind(wait))}</span></div>
            ${actCard({ act: wait.subject.act, project, read: project.read, submit })}`
            : taskWaits(wait)}
  </li>`
  return html`<div class="board-page">
    <style>
      .board-page .board-turn { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .board-page .turn-list { display: grid; gap: 12px; list-style: none; margin: 0; padding: 0; }
      .board-page .turn-list > li { display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: start;
        padding: 14px 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
      .board-page .turn-list > li > .owed-words { flex: 1 1 340px; }
      .board-page .turn-list > li > .wait-acts { display: flex; gap: 8px; flex-wrap: wrap; align-items: start; }
      .board-page .turn-task { display: contents; }
      .board-page .turn-list .turn-fix { flex: 1 1 100%; display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: start; }
      .board-page .turn-list .turn-fix > .owed-words { flex: 1 1 340px; }
      .board-page .turn-list .turn-fix > .wait-acts { display: flex; gap: 8px; flex-wrap: wrap; }
      .board-page .turn-list .owed-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
      .board-page .turn-list .owed-words p { margin: 0; }
      .board-page .turn-list .owed-words .decision { font-weight: 600; }
      .board-page .turn-count { margin: 0 0 8px; font-size: 13px; }
      .board-page .raise-choices { display: flex; gap: 8px; flex-wrap: wrap; }
      .board-page .board-work { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .board-page .task-list, .board-page .task-list ol { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 8px; }
      .board-page .task-list ol { margin: 8px 0 0 18px; padding-left: 14px; border-left: 1px dashed var(--line-strong); }
      .board-page .task-line { width: 100%; cursor: pointer; }
      .board-page .task-open { display: flex; flex-direction: column; width: 100%; padding: 0; border: 0;
        background: transparent; color: inherit; text-align: left; cursor: pointer; gap: 3px; }
      .board-page .task-open .card-head { width: 100%; box-sizing: border-box; }
      .board-page .task-open > span { display: block; }
      .board-page .task-open .desc { padding-top: 6px; }
      .board-page .task-open .for { padding: 0 12px; }
      .board-page .task-open .wait-words { display: flex; flex-direction: column; gap: 3px; padding: 4px 12px 10px; }
      .board-page .task-open .done-count { padding: 0 12px 10px; font-size: 12px; color: var(--muted); }
      .board-page .task-detail { border-top: 1px solid var(--line); }
      .board-page .task-detail .card-body { padding: 10px 14px 12px; }
      .board-page .task-controls { display: flex; flex-direction: column; gap: 8px; }
    </style>
    <section class="board-turn" aria-label="Your turn">
      <h2 class="col-title">Your turn</h2>
      ${waits[0] === undefined ? html`<p class="muted">Nothing waits on you.</p>`
        : html`${waits.length > 1 ? html`<p class="turn-count">1 of ${waits.length} waiting</p>` : null}
          <ol class="turn-list">${row(waits[0])}</ol>`}
    </section>
    <section class="board-work" aria-label="The work">
      <h2 class="col-title">The work</h2>
      ${roots.length ? html`<ol class="task-list" aria-label="Tasks">${roots.map((task) =>
        taskLine({ task, project, history, events, submit, selectedKey, onToggle: toggle }, task.key))}</ol>`
        : html`<p class="muted">No task yet.</p>`}
      ${replaced.length ? html`<details><summary>Replaced task parts</summary>
        ${replaced.map((task) => taskPanel({ task, project, history, events, submit: null, embedded: false }, task.key))}</details>` : null}
    </section>
  </div>`
}
export const boardView = (props: Parameters<typeof BoardView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${BoardView} ...${props} key=${key} />`
