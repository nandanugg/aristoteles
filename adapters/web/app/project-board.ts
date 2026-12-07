import { Result } from 'effect'
import { html } from 'htm/preact'
import { questionsFor } from '../../../core/derived/project/next-step.ts'
import { acceptedTaskContracts, rootTasks } from '../../../core/derived/project/task-tree.ts'
import { taskMembership, type Refusal } from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { actCard } from './project-act.ts'
import { proposalCard } from './project-proposal.ts'
import { questionCard } from './project-question.ts'
import { taskPanel, taskTree } from './task.ts'
import { contractBasisWords } from '../../words/project.ts'

// The board: the task queue as a tree of parents and parts, the owner's questions on their
// owners, the accepted contracts as their own promises, and every relayed act with its real
// effect. A task keeps the engine's own phase and the reason it waits. A contract or fix
// proposal is shown beside the records it changes; a replaced part stays here after the Set up
// screen has stopped showing tasks.
function BoardView({ project, history, events, submit }: Pick<ScreenProps, 'project' | 'history' | 'events' | 'submit'>) {
  const tasks = rootTasks(project)
  const contracts = acceptedTaskContracts(project)
  const proposals = [...project.proposals.values()]
  const contractProposals = proposals.filter(({ subject, phase }) => subject._tag === 'Contract' &&
    (phase._tag === 'WaitingForOwner' || phase._tag === 'Accepted' || phase._tag === 'Drafting'))
  const fixProposals = proposals.filter(({ subject, phase }) => subject._tag === 'Fix' &&
    (phase._tag === 'WaitingForOwner' || phase._tag === 'Accepted' || phase._tag === 'Drafting'))
  const replaced = [...project.tasks.values()].filter((task) => taskMembership(project, task) === 'Replaced')
  const questions = questionsFor(project, project.owner)
  const acts = [...project.acts.values()].sort((left, right) => left.askedIn - right.askedIn)
  const answer = async (submission: Parameters<typeof submit>[0]): Promise<Refusal | null> => {
    const reply = await submit(submission)
    return Result.isFailure(reply) ? reply.failure : null
  }
  return html`<div class="board-page">
    <div class="board">
      <section class="col board-tasks" aria-label="Task queue">
        <h2 class="col-title">Task queue</h2>
        ${tasks.length ? tasks.map((task) => taskTree({ task,
          project, history, events, submit: project.phase._tag === 'Active' || project.phase._tag === 'Started' ? submit : null }, task.key))
          : html`<p class="muted">No task yet.</p>`}
        ${fixProposals.length ? html`<div aria-label="Fix proposals">${fixProposals.map((proposal) =>
          proposalCard({ proposal, project, read: project.read, submit, openDirection: () => {} }, proposal.key))}</div>` : null}
        ${replaced.length ? html`<details><summary>Replaced task parts</summary>
          ${replaced.map((task) => taskPanel({ task, project, history, events, submit: null }, task.key))}</details>` : null}
      </section>
      <section class="col" aria-label="Questions on you">
        <h2 class="col-title">Questions on you</h2>
        ${questions.length ? questions.map(({ question, owner }) => questionCard({
          key: question.changedIn, question, owner, project, read: project.read, submit: answer }))
          : html`<p class="muted">No question waits for you.</p>`}
      </section>
      <section class="col" aria-label="Contracts">
        <h2 class="col-title">Contracts</h2>
        ${contracts.length ? contracts.map(({ parent, contract }) => html`<article class="card contract" key=${parent.key}>
          <div class="card-head"><span class="task-name">${parent.name}</span>
            <span class="tags">v${contract.number}</span></div>
          <div class="card-body">
            <div class="for">${parent.key} · accepted in event ${contract.acceptedIn}</div>
            <ul class="promises">${contract.value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
            <p class="muted">Basis · ${contractBasisWords(project, contract.value.basis)}</p>
          </div>
        </article>`) : html`<p class="muted">No contract binds yet.</p>`}
        ${contractProposals.map((proposal) => proposalCard({ proposal, project, read: project.read, submit,
          openDirection: () => {} }, proposal.key))}
      </section>
    </div>
    <section class="board-acts" aria-label="Relayed acts">
      <h2 class="col-title">Relayed acts</h2>
      ${acts.length ? html`<div class="act-list">${acts.map((act) => actCard({
        act, project, read: project.read, submit }, act.key))}</div>`
        : html`<p class="muted">No relayed act yet.</p>`}
    </section>
  </div>`
}
export const boardView = (props: Parameters<typeof BoardView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${BoardView} ...${props} key=${key} />`
