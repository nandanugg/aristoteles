// A direction as the domain holds it: its name, summary and words, where it comes from, its
// stages, and each standard's scope with its rules. A rule reads in one order — name and
// description, the check (a command or a question), the input the check reads, then the output
// that holds and the output that breaks — so a failing sample is the last thing seen and the
// breaking quote keeps its red edge. The proposal's own line decides which owner moves the
// modal may submit; the page never carries a move list of its own.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result } from 'effect'
import {
  Rationale, proposalLine, roleOf,
  type Direction, type Of, type Project, type Proposal, type ProposalKey, type RoleKey,
} from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { Modal } from './modal.ts'
import { Markdown } from './markdown.ts'
import { ReviewInput } from './review-input.ts'
import { icon, ICONS } from './icons.ts'
import { directionCards } from './model.ts'
// A direction proposal is either waiting for the owner or accepted. The accepted text is the
// accepted version, which may be newer than the draft the proposal still carries.
export const directionOf = (proposal: Proposal): Direction | undefined =>
  proposal.phase._tag === 'Accepted' && proposal.phase.version.value._tag === 'Direction'
    ? proposal.phase.version.value
    : proposal.value._tag === 'Direction' ? proposal.value : undefined

const roleName = (project: Project | undefined, key: Of<typeof RoleKey>): string =>
  (project === undefined ? undefined : roleOf(project, key))?.name ?? key

const placeOf = (quote: { readonly file: string; readonly lines: { readonly first: number; readonly last: number } }) =>
  `${quote.file}:${quote.lines.first}${quote.lines.last === quote.lines.first ? '' : `–${quote.lines.last}`}`

const sourceWords = (direction: Direction) => direction.source._tag === 'Company'
  ? html`<span class="source-tag">Company</span>
      <code>${direction.source.repository}</code><span aria-hidden="true">·</span>
      <code>${direction.source.commit}</code><span aria-hidden="true">·</span>
      <code>${direction.source.folder}</code>`
  : html`<span class="source-tag">Local</span><span>Written for this project</span>`

const stageWhere = (stage: Direction['stages'][number]) => stage.where._tag === 'Project'
  ? html`<span>In the project</span>`
  : stage.where._tag === 'File'
    ? html`<code>${stage.where.file}</code>`
    : html`<code>${stage.where.file}:${stage.where.lines.first}–${stage.where.lines.last}</code>`

const scopeWords = (project: Project | undefined, scope: Direction['standards'][number]['scope']) =>
  scope._tag === 'Everywhere' ? 'Everywhere'
    : [`role ${scope.role === 'None' ? 'none' : roleName(project, scope.role)}`,
      ...scope.facts.map((fact) => `${fact.name} ${fact.value}`)].join(' · ')

// The quote a prompt reads, with the place it was taken from; a command reads the project, so
// its input is the files it runs over.
function RuleInput({ rule }: { readonly rule: Direction['standards'][number]['rules'][number] }) {
  return rule.verification._tag === 'Prompt'
    ? html`<div class="input-quote">
        <code class="where">${placeOf(rule.verification.source)}</code>
        <blockquote>${rule.verification.source.text}</blockquote>
      </div>`
    : html`<span class="muted">The project’s files.</span>`
}

function KnownBreaks({ breaks }: { readonly breaks: Direction['standards'][number]['rules'][number]['knownBreaks'] }) {
  if (breaks.length === 0) return null
  return html`<div class="known-breaks">
    <span class="fit-tag breaks">Known break</span>
    ${breaks.map((quote, index) => html`<blockquote class="breaking" key=${`${placeOf(quote)}:${index}`}>
      <code class="where">${placeOf(quote)}</code>
      <span>${quote.text}</span>
    </blockquote>`)}
  </div>`
}

// One example's own words. A quote shows where it was taken from; a made-up one is the host's
// illustration and has no place.
function ExampleText({ example, fit }: {
  readonly example: Direction['standards'][number]['rules'][number]['examples']['holds'][number]
  readonly fit: 'holds' | 'breaking'
}) {
  return html`<blockquote class=${fit}>
    ${example._tag === 'Quote' ? html`<code class="where">${placeOf(example)}</code>` : null}
    <span>${example.text}</span>
  </blockquote>`
}

// A direction's whole text: its stages and its standards with each rule's own facts. The
// verification is the rule's check; the two example families are the passing and failing output.
export function DirectionBody({ direction, project }: {
  readonly direction: Direction
  readonly project?: Project
}) {
  return html`<article class="direction-page">
    <header class="direction-head">
      <h2>${direction.name}</h2>
      <div class="direction-source">${sourceWords(direction)}</div>
    </header>
    <p class="direction-summary">${direction.summary}</p>
    <${Markdown} text=${direction.text} />
    <section aria-label="Stages">
      <h3 class="section-title">Stages</h3>
      <ol class="stages">${direction.stages.map((stage, index) => html`<li class="stage" key=${index}>
        <div class="stage-head"><span class="level-tag direction">Stage</span>
          <strong>${stage.name}</strong>
          <span class="stage-role">${roleName(project, stage.role)}</span></div>
        <p>${stage.work}</p>
        <div class="stage-where">${stageWhere(stage)}</div>
      </li>`)}</ol>
    </section>
    <section aria-label="Standards">
      <h3 class="section-title">Standards</h3>
      ${direction.standards.map((standard) => html`<section class="standard level-standard"
        aria-label=${`Standard ${standard.name}`} key=${standard.name}>
        <div class="level-head"><span class="level-tag standard">Standard</span>
          <h4>${standard.name}</h4></div>
        <p>${standard.text}</p>
        <div class="standard-scope"><span class="k">Scope</span>
          <span>${scopeWords(project, standard.scope)}</span></div>
        ${standard.rules.map((rule) => html`<section class="rule level-rule"
          aria-label=${`Rule ${rule.name}`} key=${rule.name}>
          <div class="level-head"><span class="level-tag rule">Rule</span><h5>${rule.name}</h5></div>
          <p>${rule.text}</p>
          <dl class="rule-facts">
            <dt>Check</dt>
            <dd>${rule.verification._tag === 'Command'
              ? html`<code class="check">${rule.verification.text}</code>`
              : html`<span>${rule.verification.question}</span>`}</dd>
            <dt>Input</dt>
            <dd><${RuleInput} rule=${rule} /></dd>
            <dt>Passing output</dt>
            <dd class="rule-output">${rule.examples.holds.map((example, index) =>
              html`<${ExampleText} key=${index} example=${example} fit="holds" />`)}</dd>
            <dt>Failing output</dt>
            <dd class="rule-output">
              <${KnownBreaks} breaks=${rule.knownBreaks} />
              ${rule.examples.breaks.map((example, index) =>
                html`<${ExampleText} key=${index} example=${example} fit="breaking" />`)}
            </dd>
          </dl>
        </section>`)}
      </section>`)}
    </section>
  </article>`
}

export function DirectionModal({ project, proposalKey, edit, submit, onClose }: {
  readonly project: ScreenProps['project']
  readonly proposalKey: Of<typeof ProposalKey>
  readonly edit: boolean
  readonly submit: ScreenProps['submit']
  readonly onClose: () => void
}) {
  const proposal = project.proposals.get(proposalKey)
  const direction = proposal === undefined ? undefined : directionOf(proposal)
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  if (proposal === undefined || direction === undefined) return null
  const waiting = proposal.phase._tag === 'WaitingForOwner'
  const line = proposalLine.WaitingForOwner.moves
  const canAccept = waiting && line.accept.submission !== undefined
  const canSendBack = waiting && line.sendBack.submission !== undefined
  const accept = async () => {
    if (busy) return
    setBusy(true)
    try {
      const result = await submit({ read: project.read, line: 'Proposal', key: proposal.key, move: 'accept', input: {} })
      if (Result.isFailure(result)) { setFailure(result.failure.why); return }
      onClose()
    } finally {
      setBusy(false)
    }
  }
  return html`<${Modal} title="Direction" kind="wide" onClose=${onClose}>
    <${DirectionBody} direction=${direction} project=${project} />
    ${waiting ? html`<div class="direction-actions">
      ${proposal.phase._tag === 'WaitingForOwner' && proposal.phase.facts.outcomes.length
        ? html`<p class="muted direction-review-note">${proposal.phase.facts.outcomes.every((outcome) => outcome._tag === 'Holds')
          ? 'The review holds for this direction.' : 'The review found a break in this direction.'}</p>` : null}
      ${canAccept ? html`<button class="btn primary" disabled=${busy}
        onClick=${() => void accept()}>Accept</button>` : null}
      ${canSendBack ? html`<${ReviewInput} label="What should change?" action="Send back"
        onSubmit=${async (why: string) => {
          setBusy(true)
          try {
            const result = await submit({ read: project.read, line: 'Proposal', key: proposal.key, move: 'sendBack', input: { why: Rationale.make(why) } })
            if (Result.isFailure(result)) { setFailure(result.failure.why); return }
            onClose()
          } finally {
            setBusy(false)
          }
        }} />` : null}
    </div>` : proposal.phase._tag === 'Accepted'
      ? html`<p class="muted direction-accepted">Accepted · version ${proposal.phase.version.number}</p>`
      : null}
    ${failure ? html`<p class="error" role="alert">${failure}</p>` : null}
    ${edit ? html`<p class="muted direction-edit-note">${icon(ICONS.work)} A direction is guidance; edits arrive as proposals.</p>` : null}
  <//>`
}

// The directions screen: accepted directions and the proposals still waiting for the owner,
// oldest change first. A card opens the same modal the proposal cards use.
export function DirectionsView({ project, openDirection }: ScreenProps) {
  const accepted = new Set(directionCards(project).map((version) => version.acceptedIn))
  const proposals = [...project.proposals.values()].filter((proposal) => {
    if (directionOf(proposal) === undefined) return false
    return proposal.phase._tag === 'WaitingForOwner' ||
      proposal.phase._tag === 'Accepted' && accepted.has(proposal.phase.version.acceptedIn)
  }).sort((left, right) =>
    Number(right.phase._tag === 'WaitingForOwner') - Number(left.phase._tag === 'WaitingForOwner') ||
    left.changedIn - right.changedIn)
  return html`<section class="review-stage" aria-label="Directions">
    ${proposals.length ? html`<div class="review-grid">${proposals.map((proposal) => {
      const direction = directionOf(proposal)
      if (direction === undefined) return null
      return html`<button class="review-card" key=${proposal.key} data-state=${proposal.phase._tag}
        onClick=${() => openDirection(proposal.key, false)}>
        <span class="review-card-top">
          <span class="chip review-state" data-state=${proposal.phase._tag}>${proposal.phase._tag === 'WaitingForOwner'
            ? 'Waiting for you' : proposal.phase._tag === 'Accepted'
              ? `Accepted · v${proposal.phase.version.number}` : null}</span>
        </span>
        <strong>${direction.name}</strong>
        <span class="review-description">${direction.summary}</span>
        <span class="direction-card-meta">${direction.standards.length} standards · ${direction.stages.length} stages</span>
      </button>`
    })}
    </div>` : html`<p class="muted">No direction is accepted yet. The host drafts one during onboarding.</p>`}
  </section>`
}
