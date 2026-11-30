import { html } from 'htm/preact'
import { ownerWaits, type OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import { roleOf } from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { questionAddressText } from '../../words/project.ts'

const kindWord = (wait: OwnerWait) => wait.kind === 'system' ? 'system problem'
  : wait.kind === 'guidance' ? 'guidance problem'
    : wait.kind === 'relay' ? 'relay to confirm'
      : wait.kind === 'question' ? 'question'
        : wait.kind === 'proposal' ? 'proposal'
          : wait.kind === 'activation' ? 'activation' : 'end of project'

const subjectWords = (project: ScreenProps['project'], wait: OwnerWait): readonly string[] => {
  if (wait.subject._tag === 'Project') return ['Approve the activation files and start work.']
  if (wait.subject._tag === 'Question')
    return [`Question ${questionAddressText({ owner: wait.subject.owner, key: wait.subject.question.key })}`,
      wait.subject.question.text]
  if (wait.subject._tag === 'Proposal') {
    const { value } = wait.subject.proposal
    if (value._tag === 'Direction') return [`Direction · ${value.name}`, value.summary]
    if (value._tag === 'Staffing') return ['Staffing arrangement', `${value.staff.size} staff · ${value.subscriptions.size} subscriptions`]
    if (value._tag === 'Contract') return ['Contract', ...value.promises]
    if (value._tag === 'Role') return [value.name, value.summary]
    return [roleOf(project, value.role)?.name ?? 'Role', value.summary]
  }
  if (wait.subject._tag === 'Act') return [wait.subject.act.words, `target · ${wait.subject.act.target._tag}`]
  return [wait.subject.task.name, wait.subject.task.goal]
}

// One list of everything that needs the owner, derived from the engine's due steps and phases.
// Nothing here is stored: a change in the journal changes the list.
export function WaitsView({ project }: ScreenProps) {
  const waits = ownerWaits(project, project.owner)
  return html`<section class="review-stage" aria-label="Waits for you">
    ${waits.length ? html`<ol class="waits-list">${waits.map((wait, index) => html`<li class="owed" key=${index}>
      <div class="owed-words">
        <span class=${`chip kind-${wait.kind}`}>${kindWord(wait)}</span>
        ${subjectWords(project, wait).map((words, at) => html`<p key=${at} class=${at === 0 ? 'decision' : ''}>${words}</p>`)}
        <span class="muted">for · ${wait.for}</span>
      </div>
    </li>`)}</ol>` : html`<p class="muted">Nothing waits for you.</p>`}
  </section>`
}
