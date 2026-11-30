import { html } from 'htm/preact'
import { ownerWaits, type OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import { roleOf } from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { questionAddressText } from '../../words/project.ts'
import { ActCard } from './project-act.ts'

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
    return [roleOf(project, value.role)?.name ?? 'Role', value.summary]
  }
  if (wait.subject._tag === 'Act') return [wait.subject.act.words, `target · ${wait.subject.act.target._tag}`]
  return [wait.subject.task.name, wait.subject.task.goal]
}

// One list of everything that needs the owner, derived from the engine's due steps and phases.
// Nothing here is stored: a change in the journal changes the list.
export function WaitsView({ project, submit }: ScreenProps) {
  const waits = ownerWaits(project, project.owner)
  return html`<section class="review-stage waits-screen" aria-label="Waits for you">
    <style>
      .waits-screen .waits-list { display: grid; gap: 12px; list-style: none; margin: 0; padding: 0; }
      .waits-screen .waits-list > li { display: block; padding: 14px 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
      .waits-screen .relay-card { display: grid; gap: 10px; margin: 10px 0 0; padding: 0; border: 0; background: transparent; }
      .waits-screen .relay-card h3, .waits-screen .relay-card p { margin: 0; }
      .waits-screen .relay-card p { color: var(--muted); }
      .waits-screen .relay-choices { display: flex; align-items: end; gap: 10px; flex-wrap: wrap; }
      .waits-screen .relay-card label { display: grid; gap: 5px; width: min(360px, 100%); color: var(--muted); font-size: 13px; }
      .waits-screen .relay-card input { width: 100%; }
      .waits-screen .relay-card .btn { width: auto; min-width: 96px; }
    </style>
    ${waits.length ? html`<ol class="waits-list">${waits.map((wait, index) => html`<li class="owed" key=${index}>
      ${wait.subject._tag === 'Act' && wait.subject.act.phase._tag === 'Asked'
        ? html`<span class=${`chip kind-${wait.kind}`}>${kindWord(wait)}</span>
          <${ActCard} act=${wait.subject.act} project=${project} read=${project.read} submit=${submit} />`
        : null}
      ${wait.subject._tag === 'Act' ? null : html`<div class="owed-words">
        <span class=${`chip kind-${wait.kind}`}>${kindWord(wait)}</span>
        ${subjectWords(project, wait).map((words, at) => html`<p key=${at} class=${at === 0 ? 'decision' : ''}>${words}</p>`)}
        <span class="muted">for · ${wait.for}</span>
      </div>`}
    </li>`)}</ol>` : html`<p class="muted">Nothing waits for you.</p>`}
  </section>`
}
