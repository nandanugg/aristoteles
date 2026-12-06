import { html } from 'htm/preact'
import { Result } from 'effect'
import { raisedReason } from '../../../core/schema/project.ts'
import { ownerWaits, taskProblemWords, type OwnerWait } from '../../../core/derived/project/owner-waits.ts'
import {
  roleOf, taskReviewHuman, taskRole, type ProposalValue, type QuestionEvent, type Refusal, type Submission, type Task,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { actCard } from './project-act.ts'
import { proposalCard } from './project-proposal.ts'
import { questionCard } from './project-question.ts'

// The owner-wait badges are the page's grouping of the engine's due steps. A raised task is a
// guidance problem when the fault is in a rule, a contract, a task brief or the app the
// guidance describes; a staff failure, an interference or a result the owner rejected is a
// system problem. The pipeline's own assessment decides when it has one.
export type WaitKind = 'System' | 'Guidance' | 'Human' | 'Relay' | 'Question' | 'Proposal' | 'Activation' | 'End'

const taskKind = (task: Task, duty: OwnerWait['for']): WaitKind => {
  if (duty === 'Review') return 'Human'
  if (task.phase._tag === 'Raised') {
    if (task.phase.fix._tag === 'Assessed')
      return task.phase.fix.assessment.missed === 'Staff' ? 'System' : 'Guidance'
    switch (raisedReason(task.phase)) {
      case 'NoRule': case 'Misses': case 'ContractWrong': case 'TooBig': case 'WrongTask': return 'Guidance'
      case 'Tries': case 'Interference': case 'RejectedByHuman': case 'Budget': return 'System'
    }
  }
  switch (duty) {
    case 'Assess':
    case 'DraftFix':
    case 'TryAgain': return 'Guidance'
    default: return 'System'
  }
}

export const waitKind = (wait: OwnerWait): WaitKind => {
  switch (wait.subject._tag) {
    case 'Project': return 'Activation'
    case 'Act': return wait.subject.act.target._tag === 'End' ? 'End' : 'Relay'
    case 'Question': return 'Question'
    case 'Proposal': return 'Proposal'
    case 'Task': return taskKind(wait.subject.task, wait.for)
  }
}

const kindWord = (kind: WaitKind) => kind === 'System' ? 'system problem'
  : kind === 'Guidance' ? 'guidance problem'
    : kind === 'Human' ? 'human review'
    : kind === 'Relay' ? 'relay to confirm'
      : kind === 'Question' ? 'question'
        : kind === 'Proposal' ? 'proposal'
          : kind === 'Activation' ? 'activation' : 'end of project'

// A row's key is the domain record it shows, not its place in the list.
const waitKey = (wait: OwnerWait): string =>
  wait.subject._tag === 'Project' ? 'activation'
    : wait.subject._tag === 'Proposal' ? wait.subject.proposal.key
      : wait.subject._tag === 'Question'
        ? `${wait.subject.owner._tag}:${wait.subject.owner._tag === 'Project' ? 'project' : wait.subject.owner.key}/${wait.subject.question.key}`
        : wait.subject._tag === 'Act' ? wait.subject.act.key : wait.subject.task.key

const proposalTitle = (project: ScreenProps['project'], value: ProposalValue): string =>
  value._tag === 'Direction' ? `Direction · ${value.name}`
    : value._tag === 'Staffing' ? 'Staffing arrangement'
      : value._tag === 'Contract' ? 'Contract'
        : value._tag === 'Settings' ? 'Project settings'
          : value._tag === 'Role' ? `Role · ${value.name}`
            : `Role · ${roleOf(project, value.role)?.name ?? value.role}`

// The question's owner is the subject it was asked on, not the person who must answer.
const questionOwnerWords = (
  project: ScreenProps['project'], owner: QuestionEvent['owner'],
): string => {
  switch (owner._tag) {
    case 'Project': return 'on the project'
    case 'Task': {
      const task = project.tasks.get(owner.key)
      return `on task ${task?.name ?? owner.key}`
    }
    case 'Proposal': {
      const proposal = project.proposals.get(owner.key)
      return `on ${proposal ? proposalTitle(project, proposal.subject.value) : 'proposal ' + owner.key}`
    }
  }
}

function WaitRow({ project, wait, submit, go, openDirection }: {
  readonly project: ScreenProps['project']
  readonly wait: OwnerWait
  readonly submit: ScreenProps['submit']
  readonly go: ScreenProps['go']
  readonly openDirection: ScreenProps['openDirection']
}): ReturnType<typeof html> {
  const kind = waitKind(wait)
  const badge = html`<span class=${`chip kind-${kind.toLowerCase()}`}>${kindWord(kind)}</span>`
  if (wait.subject._tag === 'Project')
    return html`<li class="owed">
      <div class="owed-words">${badge}
        <p class="decision">Review the activation files before starting work.</p>
      </div>
      <div class="wait-acts"><button class="btn primary" onClick=${() => go('onboarding')}>
        Review the activation files</button></div>
    </li>`
  if (wait.subject._tag === 'Question') {
    const { question, owner } = wait.subject
    const answer = async (submission: Submission): Promise<Refusal | null> => {
      const reply = await submit(submission)
      return Result.isFailure(reply) ? reply.failure : null
    }
    return html`<li class="owed">
      <div class="owed-head">${badge}<span class="muted">${questionOwnerWords(project, owner)}</span></div>
      ${questionCard({ key: question.changedIn, question, owner, project, read: project.read, submit: answer })}
    </li>`
  }
  if (wait.subject._tag === 'Proposal')
    return html`<li class="owed">
      ${badge}
      ${wait.subject.proposal.phase._tag === 'WaitingForOwner' ? null
        : html`<p class="decision">${proposalTitle(project, wait.subject.proposal.subject.value)}</p>`}
      ${proposalCard({ proposal: wait.subject.proposal, project,
        read: project.read, submit, openDirection })}
    </li>`
  if (wait.subject._tag === 'Act')
    return html`<li class="owed">
      ${badge}
      ${actCard({ act: wait.subject.act, project, read: project.read, submit })}
    </li>`
  const { task } = wait.subject
  const person = taskReviewHuman(project, task)
  const openTask = (subject: Task) => {
    go('board')
    // The board renders the task by its domain key; move it into view after the screen paints.
    requestAnimationFrame(() => requestAnimationFrame(() =>
      document.getElementById(subject.key)?.scrollIntoView({ block: 'start' })))
  }
  return html`<li class="owed">
    <div class="owed-words">${badge}
      <p class="decision">${task.name}</p>
      ${taskProblemWords(task).map((words, at) => html`<p key=${at} class=${at === 0 ? '' : 'muted'}>${words}</p>`)}
      <p class="muted">${roleOf(project, taskRole(task))?.name ?? taskRole(task)}</p>
      ${wait.for === 'Review' && person ? html`<p class="muted">A person owes this review: ${person.name}.</p>` : null}
    </div>
    <div class="wait-acts"><button class="btn primary" onClick=${() => openTask(task)}>
      ${wait.for === 'Review' ? 'Review the stage' : 'Review the task on the board'}</button></div>
  </li>`
}
export const waitRow = (props: Parameters<typeof WaitRow>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${WaitRow} ...${props} key=${key} />`

// One list of everything that needs the owner, derived from the engine's due steps and phases.
// Nothing here is stored: a change in the journal changes the list. The engine's own due list
// orders it, oldest change first, so the rows do not invent a second order.
function WaitsView({ project, submit, go, openDirection }: Pick<ScreenProps, 'project' | 'submit' | 'go' | 'openDirection'>) {
  const waits = ownerWaits(project, project.owner)
  return html`<section class="review-stage waits-screen" aria-label="Waits for you">
    <style>
      .waits-screen .waits-list { display: grid; gap: 12px; list-style: none; margin: 0; padding: 0; }
      .waits-screen .waits-list > li { display: block; padding: 14px 16px; border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
      .waits-screen .owed-words { display: grid; gap: 3px; }
      .waits-screen .owed-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
      .waits-screen .owed-words > .chip { justify-self: start; }
      .waits-screen .owed-words p { margin: 0; }
      .waits-screen .owed-words .decision { font-weight: 600; }
      .waits-screen .waits-list > li > .chip { margin-bottom: 8px; }
      .waits-screen .wait-acts { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px; }
      .waits-screen .waits-list > li > form, .waits-screen .waits-list > li > .review-stage { margin-top: 10px; }
      .waits-screen .relay-card { display: grid; gap: 10px; margin: 8px 0 0; padding: 0; border: 0; background: transparent; }
      .waits-screen .relay-card h3, .waits-screen .relay-card p { margin: 0; }
      .waits-screen .relay-card > p { color: var(--muted); }
      .waits-screen .relay-card > p:first-of-type { color: var(--text); font-weight: 600; }
      .waits-screen .relay-choices { display: flex; align-items: end; gap: 10px; flex-wrap: wrap; }
      .waits-screen .relay-card label { display: grid; gap: 5px; width: min(360px, 100%); color: var(--muted); font-size: 13px; }
      .waits-screen .relay-card input { width: 100%; }
      .waits-screen .relay-card .btn { width: auto; min-width: 96px; }
    </style>
    ${waits.length ? html`<ol class="waits-list">${waits.map((wait) => waitRow({
      project, wait, submit, go, openDirection }, waitKey(wait)))}</ol>`
      : html`<p class="muted">Nothing waits for you.</p>`}
  </section>`
}
export const waitsView = (props: Parameters<typeof WaitsView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${WaitsView} ...${props} key=${key} />`
