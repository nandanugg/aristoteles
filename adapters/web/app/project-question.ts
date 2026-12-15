import { html } from 'htm/preact'
import {
  EventNumber,
  type AnswerKind, type Of, type Project, type Question as ProjectQuestion, type QuestionEvent,
} from '../../../core/schema/project.ts'
import { tellHostWords } from '../../words/project.ts'

const expectsView = (expects: AnswerKind): ReturnType<typeof html> | null => {
  switch (expects._tag) {
    case 'ShortAnswer':
    case 'Markdown': return null
    case 'OneChoice':
    case 'ManyChoices':
      return html`<ul class="question-options">${expects.options.map((option, index) =>
        html`<li key=${index}>${option}</li>`)}</ul>`
    case 'Matrix':
      return html`<ul class="question-options">${expects.rows.map((row, index) =>
        html`<li key=${index}>${row} · ${expects.columns.join(' / ')}</li>`)}</ul>`
  }
}

export interface QuestionCardProps {
  readonly question: ProjectQuestion
  readonly owner: QuestionEvent['owner']
  readonly project: Project
  readonly key: Of<typeof EventNumber>
}

// htm types every interpolated value as `any`, so an unchecked QuestionCard template call
// would not be checked at all. The page draws the card through this factory instead: its
// argument is the checked props record, and a missing project (the Onboarding and Waits
// crash) fails to compile.
export const questionCard = (props: QuestionCardProps): ReturnType<typeof html> =>
  html`<${QuestionCard} ...${props} />`

// A question is read-only on the page: the owner tells the host their answer, and the host relays
// it as the checked Answer act. The card still names the question, its subject and its choices.
function QuestionCard({
  question, owner, project,
}: QuestionCardProps): ReturnType<typeof html> | null {
  if (question.state._tag !== 'Open') return null
  return html`<article class="owed question" aria-label=${question.text}>
    ${owner._tag === 'Project' ? html`<p class="question-owner">Project question</p>`
      : owner._tag === 'Task' ? html`<p class="question-owner">Task · ${project.tasks.get(owner.key)?.name ?? owner.key}</p>`
        : html`<p class="question-owner">Proposal · ${project.proposals.get(owner.key)?.subject.value._tag ?? owner.key}</p>`}
    <fieldset disabled><legend>${question.text}</legend>${expectsView(question.expects)}</fieldset>
    <p class="muted tell-host">${tellHostWords('answer')}</p>
  </article>`
}
