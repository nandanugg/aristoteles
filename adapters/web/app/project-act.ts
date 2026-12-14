import { html } from 'htm/preact'
import { useEffect, useState } from 'preact/hooks'
import { Result, Schema } from 'effect'
import {
  Markdown, Rationale, RoleKey, StoredEvents, TaskKey, proposalText, roleOf, staffOfSession,
  type ActMove, type Of, type PartitionDraft, type Project, type ProposalValue, type ReadPosition,
  type Refusal as ProjectRefusal, type RelayedAct, type StoredActor, type StoredEvent,
  type Submission, type Evidence, type Summary,
} from '../../../core/schema/project.ts'
import { contractBasisWords, relayedActWords, summaryWords } from '../../words/project.ts'
import type { ProposalReply } from './project-api.ts'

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

export const actEffectLines = (project: Project, move: Of<typeof ActMove>): readonly Of<typeof Markdown>[] => {
  switch (move._tag) {
    case 'Answer': return answerEffectLines(project, move)
    case 'SendBack': return [Markdown.make(`Send the proposal ${move.proposal} back: ${move.why}`)]
    case 'Back': return backEffectLines(taskLabel(project, move.task), move)
    case 'TakeAsIs': return [Markdown.make(`Take ${taskLabel(project, move.task)} as is: ${move.why}`)]
    case 'TryAgain': return [Markdown.make(`Try ${taskLabel(project, move.task)} again.`)]
    case 'Start': return [Markdown.make('Start the project work.')]
    case 'Drop': return dropEffectLines(taskLabel(project, move.task), move)
    case 'Accept': return acceptEffectLines(project, move)
    case 'Settings': return [
      Markdown.make('Change the project settings'),
      Markdown.make(`Retry limit · ${move.retryLimit}`),
      Markdown.make(`Host wait · ${move.hostWait} minutes`),
      Markdown.make(`Why: ${move.why}`),
    ]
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
// disagree about the relayer, the move or the risk. The effect lines are the card's own.
export const actCardWords = (project: Project, act: RelayedAct): readonly Of<typeof Markdown>[] => [
  ...relayedActWords(project, act).split('\n')
    // The actor line below replaces the phase's generic decline reason.
    .filter((line) => act.phase._tag !== 'Declined' || !line.startsWith('Declined: '))
    .map((line) => Markdown.make(line)),
  ...actEffectLines(project, act.move),
]

// The act line's own event names who ended an ask: the owner declines and the host withdraws.
// The phase keeps only the reason, so the card reads the event at the act's changedIn from the
// journal the page is already served; no state is copied onto the act.
const actEvents = new Map<number, Promise<StoredEvent | undefined>>()

const actEventOf = (act: RelayedAct): Promise<StoredEvent | undefined> => {
  const cached = actEvents.get(act.changedIn)
  if (cached) return cached
  const load = (async () => {
    if (typeof location === 'undefined' || typeof fetch === 'undefined') return undefined
    try {
      const response = await fetch(new URL('/api/project/events?after=' + (act.changedIn - 1), location.origin))
      if (!response.ok) return undefined
      const events = Schema.decodeUnknownSync(StoredEvents)(await response.json())
      return events.find((event) => event.number === act.changedIn && event.line === 'Act' && event.key === act.key)
    } catch (error) {
      // The act event is optional card detail: an unavailable read falls back to the phase's
      // own words, but the fault is named in the console rather than swallowed.
      console.error('The act event could not be read.', error)
      return undefined
    }
  })()
  actEvents.set(act.changedIn, load)
  return load
}

export const declinedActWords = (
  project: Project, act: RelayedAct, actor: StoredActor | undefined,
): string => {
  if (act.phase._tag !== 'Declined') return ''
  if (actor?._tag === 'Human') return `Declined by the owner: ${act.phase.why}`
  if (actor?._tag === 'Session') {
    const session = project.sessions.get(actor.key)
    const staff = session && staffOfSession(project, session)
    return `Withdrawn by ${staff?.name ?? session?.staff ?? actor.key}: ${act.phase.why}`
  }
  return `Declined: ${act.phase.why}`
}

const useDeclinedActor = (act: RelayedAct): StoredActor | undefined => {
  const [actor, setActor] = useState<StoredActor | undefined>(undefined)
  useEffect(() => {
    if (act.phase._tag !== 'Declined') return undefined
    let live = true
    void actEventOf(act).then((event) => {
      if (live && event?.line === 'Act') setActor(event.actor)
    })
    return () => { live = false }
  }, [act.key, act.changedIn, act.phase._tag])
  return actor
}

function ActCard({ act, project, read, submit }: {
  readonly act: RelayedAct
  readonly project: Project
  readonly read: Of<typeof ReadPosition>
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}): ReturnType<typeof html> | null {
  const [busy, setBusy] = useState(false)
  const [why, setWhy] = useState('')
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  const declinedBy = useDeclinedActor(act)
  const value = actEffectValue(project, act.move)
  const choose = async (move: 'accept' | 'decline') => {
    if (busy) return
    setBusy(true)
    const result = await submit(move === 'accept'
      ? { read, line: 'Act', key: act.key, _tag: 'accept', move: 'accept', input: {} }
      : { read, line: 'Act', key: act.key, _tag: 'decline', move: 'decline', input: { why: Rationale.make(why) } })
    setFailure(Result.isFailure(result) ? result.failure : null)
    setBusy(false)
  }
  if (act.phase._tag !== 'Asked') {
    return html`<article class="review-stage act-card relay-card" id=${act.key}>
      <h3>Relayed owner act · ${act.phase._tag}</h3>
      ${actCardWords(project, act).map((words) => html`<p>${words}</p>`)}
      ${value ? html`<pre class="act-value">${value}</pre>` : null}
      ${act.phase._tag === 'Declined'
        ? html`<p class="act-by">${declinedActWords(project, act, declinedBy)}</p>` : null}
    </article>`
  }
  return html`<article class="review-stage act-card relay-card" id=${act.key}>
    <h3>Relayed owner act</h3>
    ${actCardWords(project, act).map((words) => html`<p>${words}</p>`)}
    ${value ? html`<pre class="act-value">${value}</pre>` : null}
    <div class="relay-choices">
      <button class="btn primary" disabled=${busy} onClick=${() => void choose('accept')}>Yes</button>
      <label>Why no?<input value=${why} onInput=${(event: Event) => setWhy((event.target as HTMLInputElement).value)} /></label>
      <button class="btn" disabled=${busy || why.trim() === ''} onClick=${() => void choose('decline')}>No</button>
    </div>
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </article>`
}
export const actCard = (props: Parameters<typeof ActCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ActCard} ...${props} key=${key} />`
