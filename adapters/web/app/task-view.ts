// The view-only task modal: the state and who it sits with, the warning a raised task
// carries, the owner-facing summary, the parts of a split task and the task line's history.
// No owner decision lives here; the modal only closes or opens one of its parts.
import { html } from 'htm/preact'
import {
  Name, Rationale, runRoot, taskRole,
  type EventNumber, type Of, type Project, type ProposalValue, type RoleKey,
  type StoredEvent, type Task, type TaskEvent, type TaskKey, type TaskPhase, type Timestamp,
} from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { taskCarriedResults } from '../../../core/derived/project/task-tree.ts'
import { taskPlacementRole } from '../../../core/derived/project/work-layout.ts'
import {
  historyTimeWords, recheckingWords, taskEventWords, taskFixWords, taskPartStateWords,
  taskProblemWords, taskRaisedWaitsWords, taskStateWords, taskViewLabels, taskWhoRoleWords,
} from '../../words/project.ts'
import { modal } from './modal.ts'
import { summaryView } from './summary.ts'

// One row of the task line's history: the event's instant, its move and resulting phase,
// and one concise line of words. The journal's Task events are the only source.
export type TaskHistoryRow = Readonly<{
  readonly number: Of<typeof EventNumber>
  readonly at: Of<typeof Timestamp>
  readonly from: TaskEvent['from']
  readonly move: TaskEvent['move']
  readonly phase: TaskPhase['_tag']
  readonly words: Of<typeof Rationale>
}>

// One part shown for a split parent: the current partition's parts and any carried Done item.
export type TaskPartRow = Readonly<{
  readonly key: Of<typeof TaskKey>
  readonly name: Of<typeof Name>
  readonly state: Of<typeof Name>
  readonly membership: 'Current' | 'Replaced'
}>

// The ticket root task above any task (a root is its own ticket).
export const taskRoot = (project: Project, task: Task): Task => runRoot(project, task)

// The role whose work this task currently sits on, from the shared placement rule, falling back
// to the worker role when nothing places the task.
const taskPartyRole = (task: Task): Of<typeof RoleKey> =>
  taskPlacementRole(task)?.role ?? taskRole(task)

// Role name · staff name, resolved safely when a role has no staff or a removed role has no
// current definition. The displayed words live in adapters/words.
export const taskWhoWords = (
  project: Project, task: Task, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): string => taskWhoRoleWords(project, taskPartyRole(task), guidance)

// The current partition's parts, then any Done item carried from the basis run.
export const taskParts = (project: Project, task: Task): readonly TaskPartRow[] => {
  if (task.work._tag !== 'Parent') return []
  const current: TaskPartRow[] = task.work.partition.parts.map((part) => {
    const child = project.tasks.get(part.task)
    return {
      key: part.task,
      name: child?.name ?? Name.make(String(part.task)),
      state: Name.make(taskPartStateWords(child)),
      membership: 'Current',
    }
  })
  const seen = new Set(current.map(({ key }) => key))
  const carried: TaskPartRow[] = taskCarriedResults(project, task)
    .filter((child) => !seen.has(child.key))
    .map((child) => ({
      key: child.key,
      name: child.name,
      state: Name.make(taskStateWords(child.phase)),
      membership: 'Replaced',
    }))
  return [...current, ...carried]
}

// The task line's events for one task, oldest first. Every Task event is a row, and the
// Done event carries the instant it happened; the current task supplies the final state.
export const taskHistory = (
  _project: Project, task: Task, events: readonly StoredEvent[],
): readonly TaskHistoryRow[] => {
  const taskEvents = events
    .filter((event): event is TaskEvent => event.line === 'Task' && event.key === task.key)
    .sort((left, right) => Number(left.number) - Number(right.number))
  return taskEvents.map((event, index) => {
    const next = taskEvents[index + 1]
    const to = next?.from ?? task.phase._tag
    return {
      number: event.number,
      at: event.at,
      from: event.from,
      move: event.move,
      phase: to,
      words: Rationale.make(taskEventWords(event, to)),
    }
  })
}

const TASK_VIEW_STYLE = `
.task-view { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
.task-view h4 { margin: 0 0 6px; font-size: 12px; letter-spacing: .03em; text-transform: uppercase; color: var(--muted); }
.task-view-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; }
.task-view-state { font-size: 12px; font-weight: 700; padding: 2px 9px; border-radius: 10px; background: var(--surface-2); color: var(--muted); border: 1px solid var(--line); }
.task-view-state.raised { color: var(--amber); background: var(--amber-tint); border-color: var(--amber-line); }
.task-view-state.working, .task-view-state.reviewing { color: var(--accept); background: var(--accept-tint); border-color: var(--accept-tint); }
.task-view-state.sent, .task-view-state.readytoreview { color: var(--amber); background: var(--amber-tint); border-color: var(--amber-line); }
.task-view-who { color: var(--muted); font-size: 13px; }
.task-view-recheck { margin: 0; padding: 6px 10px; border-radius: 8px; background: var(--blue-tint); color: var(--blue); font-size: 13px; font-weight: 600; }
.task-view-warning { padding: 8px 12px; border-radius: 8px; border: 1px solid var(--amber-line); background: var(--amber-tint); color: var(--amber); font-size: 13px; display: flex; flex-direction: column; gap: 4px; }
.task-view-warning p { margin: 0; }
.task-view-waits, .task-view-fix { font-weight: 600; }
.task-view-summary .summary { font-size: 13.5px; color: var(--text); }
.task-view-parts ul { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.task-view-parts li { display: flex; align-items: center; gap: 8px; padding: 6px 10px; border-radius: 8px; background: var(--surface-2); font-size: 13.5px; }
.task-view-part-link { border: 0; background: transparent; padding: 0; color: var(--text); font-weight: 500; cursor: pointer; text-align: left; text-decoration: underline; text-decoration-color: var(--line-strong); text-underline-offset: 2px; }
.task-view-part-link:hover { color: var(--blue); }
.task-view-carried { font-size: 11px; color: var(--faint); border: 1px solid var(--line); border-radius: 8px; padding: 0 6px; }
.task-view-part-state { margin-left: auto; font-size: 11px; font-weight: 700; color: var(--muted); }
.task-view-history ol { list-style: none; margin: 0; padding: 0 0 0 14px; border-left: 2px solid var(--line); display: flex; flex-direction: column; gap: 7px; }
.task-view-history li { position: relative; font-size: 13px; color: var(--text); }
.task-view-history li::before { content: ""; position: absolute; left: -20px; top: 4px; width: 10px; height: 10px; border-radius: 50%; background: var(--surface); border: 2px solid var(--port); }
.task-view-history time { color: var(--muted); font: 500 11.5px var(--mono); margin-right: 6px; }
.task-view-history .history-warning::before { border-color: var(--amber); }
.task-view-history .history-good::before { border-color: var(--accept); background: var(--accept); }
.modal:has(.task-view-ticket) .modal-heading { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; }
.modal:has(.task-view-ticket) .task-view-ticket { order: -1; color: var(--muted); font-size: 12.5px; }
`

function TaskViewBody({ project, history, events, taskKey, openTask }: {
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly taskKey: Of<typeof TaskKey>
  readonly openTask: (key: Of<typeof TaskKey>) => void
}): ReturnType<typeof html> | null {
  const task = project.tasks.get(taskKey)
  if (!task) return null
  const problem = task.phase._tag === 'Raised' ? taskProblemWords(task) : []
  const waits = taskRaisedWaitsWords(project, task)
  const fix = taskFixWords(project, task)
  const recheck = recheckingWords(project, task)
  const parts = taskParts(project, task)
  const rows = taskHistory(project, task, events)
  const historyTone = (row: TaskHistoryRow): string =>
    row.phase === 'Done' ? 'history-good'
      : row.move === 'raise' || row.move === 'drop' || row.phase === 'Raised' || row.phase === 'Dropped'
        ? 'history-warning' : ''
  return html`<div class="task-view">
    <style>${TASK_VIEW_STYLE}</style>
    <div class="task-view-head">
      <span class=${`task-view-state ${task.phase._tag.toLowerCase()}`}>${taskStateWords(task.phase)}</span>
      <span class="task-view-who">${taskWhoWords(project, task, history.guidance)}</span>
    </div>
    ${recheck ? html`<p class="task-view-recheck">${recheck}</p>` : null}
    ${task.phase._tag === 'Raised' ? html`<section class="task-view-warning" aria-label=${taskViewLabels.raisedWarning} role="status">
      ${problem.map((words, index) => html`<p key=${index}>${index === 0
        ? html`<strong>${taskViewLabels.raised}</strong>${taskViewLabels.separator}${words}` : words}</p>`)}
      ${waits ? html`<p class="task-view-waits">${waits}</p>` : null}
      ${fix ? html`<p class="task-view-fix">${fix}</p>` : null}
    </section>` : null}
    <section class="task-view-summary" aria-label=${taskViewLabels.summary}>
      <h4>${taskViewLabels.summary}</h4>
      ${summaryView({ summary: task.summary })}
    </section>
    ${parts.length > 0 ? html`<section class="task-view-parts" aria-label=${taskViewLabels.parts}>
      <h4>${taskViewLabels.parts}</h4>
      <ul>${parts.map((part) => html`<li key=${part.key}>
        ${openTask
          ? html`<button type="button" class="task-view-part-link"
              onClick=${() => openTask(part.key)}>${part.name}</button>`
          : html`<span class="task-view-part-name">${part.name}</span>`}
        ${part.membership === 'Replaced' ? html`<span class="task-view-carried">${taskViewLabels.carried}</span>` : null}
        <span class="task-view-part-state">${part.state}</span>
      </li>`)}</ul>
    </section>` : null}
    ${rows.length > 0 ? html`<section class="task-view-history" aria-label=${taskViewLabels.history}>
      <h4>${taskViewLabels.history}</h4>
      <ol>${rows.map((row) => html`<li key=${row.number} class=${historyTone(row)}>
        <time dateTime=${new Date(row.at.epochMilliseconds).toISOString()}>${historyTimeWords(row.at)}</time>
        <span>${row.words}</span>
      </li>`)}</ol>
    </section>` : null}
  </div>`
}

export const taskView = (props: Parameters<typeof TaskViewBody>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TaskViewBody} ...${props} key=${key} />`

function TaskViewModal({ project, history, events, taskKey, onClose, openTask }: {
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly taskKey: Of<typeof TaskKey>
  readonly onClose: () => void
  readonly openTask: (key: Of<typeof TaskKey>) => void
}): ReturnType<typeof html> | null {
  const task = project.tasks.get(taskKey)
  if (!task) return null
  const root = taskRoot(project, task)
  return modal({
    title: task.name,
    kind: root.name,
    headingAside: html`<span class="task-view-ticket">${root.name}</span>`,
    onClose,
    children: taskView({ project, history, events, taskKey, openTask }),
  })
}

export const taskViewModal = (props: Parameters<typeof TaskViewModal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TaskViewModal} ...${props} key=${key} />`
