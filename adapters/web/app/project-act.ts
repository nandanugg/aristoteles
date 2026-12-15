import { html } from 'htm/preact'
import {
  Markdown, RoleKey, TaskKey, proposalText, roleOf,
  type ActMove, type Budget, type Of, type PartitionDraft, type Project, type ProposalValue, type RelayedAct,
  type Summary, type Evidence,
} from '../../../core/schema/project.ts'
import { contractBasisWords, relayedActWords, summaryWords } from '../../words/project.ts'

const taskLabel = (project: Project, key: Of<typeof TaskKey>) => project.tasks.get(key)?.name ?? key
const roleLabel = (project: Project, key: Of<typeof RoleKey>) => roleOf(project.roles, key)?.name ?? key

const evidenceWords = (evidence: Of<typeof Evidence>): string => {
  const source = evidence.source._tag === 'Part' ? ` (from ${evidence.source.task} at ${evidence.source.doneIn})`
    : evidence.source._tag === 'Artifact' ? ` · artifact ${evidence.source.name}` : ''
  const words = evidence.observed._tag === 'CommandOutput'
    ? `${evidence.observed.command.text} · exit ${evidence.observed.exit} · ${evidence.observed.stdout}${evidence.observed.stderr ? ' · ' + evidence.observed.stderr : ''}${source}`
    : `${evidence.observed.file}:${evidence.observed.lines.first}–${evidence.observed.lines.last} · ${evidence.observed.text}${source}`
  // A command's captured output is not a Markdown word; the journal's NUL filter still holds.
  return words.replaceAll('\0', '')
}

// A summary as its Pyramid-order lines: the lead sentence, then each supporting point.
const summaryEffectLines = (summary: Summary): readonly Of<typeof Markdown>[] => [
  Markdown.make(summary.lead),
  ...summary.points.map((point) => Markdown.make('- ' + point)),
]

const orderWords = (order: PartitionDraft['parts'][number]['order'], taskName: (key: Of<typeof TaskKey>) => string) =>
  order._tag === 'Independent' ? 'Independent'
    : order._tag === 'Parallel' ? 'Parallel'
      : `Serial · after ${order.after.map(taskName).join(', ')} · needs ${order.needs}`

// Every part of the proposed split, with its own summary, stage, order and why, so the owner's
// yes is a yes to the work the parts will do and not only to the count. The second argument may
// be the task-name resolver (or a legacy role resolver, ignored now that a part names its stage).
export const splitEffectLines = (
  partition: PartitionDraft,
  taskNameOrRoleName: ((key: Of<typeof TaskKey>) => string) | ((key: Of<typeof RoleKey>) => string),
  taskNameMaybe?: (key: Of<typeof TaskKey>) => string,
): readonly Of<typeof Markdown>[] => {
  const taskName = taskNameMaybe ?? taskNameOrRoleName as (key: Of<typeof TaskKey>) => string
  return [
    Markdown.make(`Why split: ${partition.why}`),
    Markdown.make(`Fits the review: ${partition.reviewFit}`),
    ...partition.parts.map((part, index) => Markdown.make(
      `${index + 1}. ${part.name} · ${part.stage} · ${orderWords(part.order, taskName)} · summary: ${summaryWords(part.summary)} · why: ${part.why}`)),
  ]
}

// A drop carries the finding the sender looked at; the owner sees the tag and the observation,
// not only the reason the sender typed.
export const dropEffectLines = (
  taskName: string,
  move: Extract<ActMove, { _tag: 'Drop' }>,
): readonly Of<typeof Markdown>[] => [
  Markdown.make(`Drop ${taskName}: ${move.why}`),
  ...(move.found._tag === 'None'
    ? [Markdown.make('Found: no finding reported.')]
    : [Markdown.make(`Found: ${move.found._tag} · ${move.found.evidence.map(evidenceWords).join('; ')}`)]),
]

export const backEffectLines = (
  taskName: string,
  move: Extract<ActMove, { _tag: 'Back' }>,
): readonly Of<typeof Markdown>[] => [
  Markdown.make(`Back ${taskName} to a corrected brief.`),
  Markdown.make('New summary:'),
  ...summaryEffectLines(move.summary),
  Markdown.make(`Why: ${move.why}`),
]

const questionFor = (project: Project, move: Extract<ActMove, { _tag: 'Answer' }>) => {
  switch (move.owner._tag) {
    case 'Project': return project.questions.get(move.key)
    case 'Task': return project.tasks.get(move.owner.key)?.questions.get(move.key)
    case 'Proposal': return project.proposals.get(move.owner.key)?.questions.get(move.key)
  }
}

// The answer text as the journal carries it, with choice and matrix indexes named by the
// question's own option labels.
export const answerEffectLines = (
  project: Project,
  move: Extract<ActMove, { _tag: 'Answer' }>,
): readonly Of<typeof Markdown>[] => {
  const expects = questionFor(project, move)?.expects
  const choice = (index: number) => expects?._tag === 'OneChoice' || expects?._tag === 'ManyChoices'
    ? expects.options[index] ?? String(index) : String(index)
  const answer = move.answer
  switch (answer._tag) {
    case 'ShortAnswer':
    case 'Markdown': return [Markdown.make(`Answer: ${answer.text}`)]
    case 'OneChoice': return [Markdown.make(`Answer: ${choice(answer.picked)}`)]
    case 'ManyChoices': return [Markdown.make(`Answer: ${answer.picked.map(choice).join(', ')}`)]
    case 'Matrix': {
      const rows = expects?._tag === 'Matrix' ? expects.rows : undefined
      const columns = expects?._tag === 'Matrix' ? expects.columns : undefined
      return answer.cells.map((cell, index) => Markdown.make(
        `${rows?.[index] ?? `Row ${index + 1}`}: ${columns?.[cell] ?? cell}`))
    }
  }
}

// A new role names itself and the responsibilities the project accepts with it, so an add-role
// relay reads as the role it creates rather than its encoded value.
export const roleEffectLines = (
  value: Extract<ProposalValue, { _tag: 'Role' }>,
): readonly Of<typeof Markdown>[] => [
  Markdown.make(`Accept the role ${value.name}`),
  Markdown.make(`Icon · ${value.icon}`),
  ...summaryEffectLines(value.summary),
  Markdown.make(value.introduction),
  ...value.duties.map((duty) => Markdown.make('- ' + duty)),
]

// Accept names the exact subject and value the proposal carries: a direction's summary and stages, a
// responsibility's duties, a contract's promises or the staffing plan. A value added later (a new
// role) falls back to its exact encoded value in actEffectValue.
export const acceptEffectLines = (
  project: Project,
  move: Extract<ActMove, { _tag: 'Accept' }>,
): readonly Of<typeof Markdown>[] => {
  const proposal = project.proposals.get(move.proposal)
  if (!proposal) return [Markdown.make(`Accept proposal ${move.proposal}: the proposal is not in the journal.`)]
  const value = proposal.subject.value
  const tag: string = value._tag
  switch (value._tag) {
    case 'Direction': return [
      Markdown.make(`Accept the direction ${value.name}`),
      ...summaryEffectLines(value.summary),
      ...value.stages.map((stage) => Markdown.make(
        `Stage ${stage.name} · ${roleLabel(project, stage.role)} · ${stage.brief}`)),
    ]
    case 'Responsibility': return [
      Markdown.make(`Accept the responsibility of ${roleLabel(project, value.role)}`),
      Markdown.make(`Icon · ${value.icon}`),
      ...summaryEffectLines(value.summary),
      Markdown.make(value.introduction),
      ...value.duties.map((duty) => Markdown.make('- ' + duty)),
    ]
    case 'Role': return roleEffectLines(value)
    case 'Removed': return [
      Markdown.make(`Accept the removal of ${roleLabel(project, value.role)}`),
      Markdown.make(`Why: ${value.why}`),
    ]
    case 'Contract': return [
      Markdown.make(`Accept the contract with ${value.promises.length} promise${value.promises.length === 1 ? '' : 's'}`),
      ...value.promises.map((promise) => Markdown.make('- ' + promise)),
      ...(value.basis._tag === 'Present'
        ? [Markdown.make(`Pinned basis: ${contractBasisWords(project, value.basis)}`)] : []),
    ]
    case 'Staffing': return [
      Markdown.make('Accept the staffing arrangement'),
      ...[...value.staff.values()].map((staff) => Markdown.make(
        `${staff.name} · ${staff.model} · ${staff.roles.map((key) => roleLabel(project, key)).join(', ')}`)),
    ]
    case 'Settings': return [
      Markdown.make('Accept the project settings'),
      Markdown.make(`Retry limit · ${value.retryLimit}`),
      Markdown.make(`Host wait · ${value.hostWait} minutes`),
    ]
  }
  return [Markdown.make(`Accept proposal ${proposal.key} · ${tag}`)]
}

const budgetWords = (value: Budget): string => [
  value.tokens._tag === 'Limited' ? `${value.tokens.max} tokens` : 'unlimited tokens',
  value.minutes._tag === 'Limited' ? `${value.minutes.max} minutes` : 'unlimited minutes',
].join(' · ')

export const actEffectLines = (project: Project, move: Of<typeof ActMove>): readonly Of<typeof Markdown>[] => {
  switch (move._tag) {
    case 'Answer': return answerEffectLines(project, move)
    case 'SendBack': return [Markdown.make(`Send the proposal ${move.proposal} back: ${move.why}`)]
    case 'Back': return backEffectLines(taskLabel(project, move.task), move)
    case 'TakeAsIs': return [Markdown.make(`Take ${taskLabel(project, move.task)} as is: ${move.why}`)]
    case 'TryAgain': return [Markdown.make(`Try ${taskLabel(project, move.task)} again.`)]
    case 'Drop': return dropEffectLines(taskLabel(project, move.task), move)
    case 'Accept': return acceptEffectLines(project, move)
    case 'Settings': return [
      Markdown.make('Change the project settings'),
      Markdown.make(`Retry limit · ${move.retryLimit}`),
      Markdown.make(`Host wait · ${move.hostWait} minutes`),
      Markdown.make(`Why: ${move.why}`),
    ]
    case 'AddBudget': return [
      Markdown.make(`Add budget to ${taskLabel(project, move.task)}`),
      Markdown.make(`Budget · ${budgetWords(move.value)}`),
    ]
    case 'Remove': return [Markdown.make(`Remove the proposal ${move.proposal}: ${move.why}`)]
    case 'Start': return [Markdown.make('Accept and activate the onboarding drafts.')]
    case 'Split':
      return splitEffectLines(move.partition, (key: Of<typeof TaskKey>) => taskLabel(project, key))
  }
}

// The exact encoded value behind an accept, for the value kinds the card cannot spell out.
export const actEffectValue = (project: Project, move: Of<typeof ActMove>): string | undefined => {
  if (move._tag !== 'Accept') return undefined
  const proposal = project.proposals.get(move.proposal)
  return proposal ? proposalText(proposal.subject.value) : undefined
}

// The card's shared lines are the words renderer's own lines, so the CLI and the page cannot
// disagree about the relayer or the move. The effect lines are the card's own.
export const actCardWords = (project: Project, act: RelayedAct): readonly Of<typeof Markdown>[] => [
  ...relayedActWords(project, act).split('\n').map((line) => Markdown.make(line)),
  ...actEffectLines(project, act.move),
]

// A relayed act is read-only on the page: it already applied at relay, so the card records the
// owner's words, the move and its effect with no Yes/No control.
function ActCard({ act, project }: {
  readonly act: RelayedAct
  readonly project: Project
}): ReturnType<typeof html> {
  const value = actEffectValue(project, act.move)
  return html`<article class="review-stage act-card relay-card" id=${act.key}>
    <h3>Relayed owner act · ${act.phase._tag}</h3>
    ${actCardWords(project, act).map((words) => html`<p>${words}</p>`)}
    ${value ? html`<pre class="act-value">${value}</pre>` : null}
  </article>`
}
export const actCard = (props: Parameters<typeof ActCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ActCard} ...${props} key=${key} />`
