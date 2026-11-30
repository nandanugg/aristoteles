import { Result } from 'effect'
import { html } from 'htm/preact'
import { questionsFor } from '../../../core/derived/project/next-step.ts'
import type { Refusal } from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { QuestionCard } from './project-question.ts'
import { TaskTree } from './task.ts'
import { contractLines, taskForest } from './model.ts'
import './project-board.css'

// The board: the task tree of the project, the owner's questions, and the accepted contracts.
// A task keeps the engine's own phase and shows the review facts it carries.
export function BoardView({ project, history, submit }: ScreenProps) {
  const tasks = taskForest(project)
  const contracts = contractLines(project)
  const questions = questionsFor(project, project.owner)
  const answer = async (submission: Parameters<typeof submit>[0]): Promise<Refusal | null> => {
    const reply = await submit(submission)
    return Result.isFailure(reply) ? reply.failure : null
  }
  return html`<div class="board-columns">
    <section class="board-column" aria-label="Tasks">
      <h2 class="col-title">Tasks</h2>
      ${tasks.length ? tasks.map((node) => html`<${TaskTree} key=${node.task.key} task=${node.task}
        project=${project} history=${history} submit=${project.phase._tag === 'Active' ? submit : null} />`)
        : html`<p class="muted">No task yet.</p>`}
    </section>
    <section class="board-column" aria-label="Questions">
      <h2 class="col-title">Questions on you</h2>
      ${questions.length ? questions.map(({ question, owner }) => html`<${QuestionCard} key=${question.key}
        question=${question} owner=${owner} project=${project} read=${project.read} submit=${answer} />`)
        : html`<p class="muted">No question waits for you.</p>`}
    </section>
    <section class="board-column" aria-label="Contracts">
      <h2 class="col-title">Contracts</h2>
      ${contracts.length ? contracts.map(({ parent, contract }) => html`<article class="card contract" key=${parent.key}>
        <div class="card-head"><span class="task-name">${parent.name}</span>
          <span class="tags">v${contract.number}</span></div>
        <div class="card-body">
          <div class="for">${parent.key}</div>
          <ul>${contract.value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
          ${contract.value.basis._tag === 'Present' ? html`<p class="muted">basis · ${JSON.stringify(contract.value.basis)}</p>` : null}
        </div>
      </article>`) : html`<p class="muted">No contract binds yet.</p>`}
    </section>
  </div>`
}
