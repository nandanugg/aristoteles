import { html } from 'htm/preact'
import type { Direction, Of, ProposalKey } from '../../../core/schema/project.ts'
import type { ScreenProps } from './project-shell.ts'
import { Modal } from './modal.ts'
import { Markdown } from './markdown.ts'
import { icon, ICONS } from './icons.ts'
import { directionCards } from './model.ts'

// A direction's whole text: its stages and its standards with each rule's own facts. The
// verification is the rule's check; the two example families are the passing and failing output.
export function DirectionBody({ direction }: { readonly direction: Direction }) {
  return html`<article class="direction-page">
    <header class="direction-head"><h2>${direction.name}</h2></header>
    <p class="direction-summary">${direction.summary}</p>
    <${Markdown} text=${direction.text} />
    <div class="muted">${direction.source._tag === 'Company'
      ? html`${direction.source.repository} · ${direction.source.commit} · ${direction.source.folder}`
      : 'Written for this project'}</div>
    <section aria-label="Stages"><h3 class="section-title">Stages</h3>
      <ol>${direction.stages.map((stage, index) => html`<li key=${index}>
        <strong>${stage.name}</strong> · ${stage.work} · ${stage.where._tag}
        ${stage.where._tag === 'File' ? html` · ${stage.where.file}` : null}
      </li>`)}</ol>
    </section>
    <section aria-label="Standards"><h3 class="section-title">Standards</h3>
      ${direction.standards.map((standard) => html`<section class="standard" key=${standard.name}>
        <h4>${standard.name}</h4><p>${standard.text}</p>
        <div class="muted">${standard.scope._tag === 'Everywhere' ? 'Everywhere'
          : html`Where role ${standard.scope.role} and ${standard.scope.facts.map((fact) => `${fact.name} ${fact.value}`).join(', ')}`}</div>
        ${standard.rules.map((rule) => html`<div class="rule" key=${rule.name}>
          <h5>${rule.name}</h5>
          <p>${rule.text}</p>
          <div class="kv"><span class="k">Check</span><span class="v">${rule.verification._tag === 'Command'
            ? html`<code>${rule.verification.text}</code>`
            : html`${rule.verification.question} · source ${rule.verification.source.file}:${rule.verification.source.lines.first}–${rule.verification.source.lines.last}`}</span></div>
          <div class="kv"><span class="k">Input</span><span class="v">${rule.verification._tag === 'Command'
            ? html`<code>${rule.verification.text}</code>`
            : html`${rule.verification.source.text}`}</span></div>
          <div class="example-pair">
            <div><span class="fit-tag holds">Passing output</span>
              ${rule.examples.holds.map((example) => html`<blockquote>${example.text}</blockquote>`)}</div>
            <div><span class="fit-tag breaks">Failing output</span>
              ${rule.examples.breaks.map((example) => html`<blockquote class="breaking">${example.text}</blockquote>`)}</div>
          </div>
        </div>`)}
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
  const direction = proposal?.phase._tag === 'Accepted' && proposal.phase.version.value._tag === 'Direction'
    ? proposal.phase.version.value : proposal?.value._tag === 'Direction' ? proposal.value : undefined
  if (!direction) return null
  return html`<${Modal} title=${direction.name} kind="wide" onClose=${onClose}>
    <${DirectionBody} direction=${direction} />
    ${proposal?.phase._tag === 'WaitingForOwner'
      ? html`<div class="modal-foot">
        <button class="btn primary" onClick=${async () => {
          await submit({ read: project.read, line: 'Proposal', key: proposal.key, move: 'accept', input: {} })
          onClose()
        }}>Accept</button></div>` : null}
    ${edit ? html`<p class="muted">${icon(ICONS.work)} A direction is guidance; edits arrive as proposals.</p>` : null}
  <//>`
}

export function DirectionsView({ project, openDirection }: ScreenProps) {
  const cards = directionCards(project)
  const proposals = [...project.proposals.values()].filter((proposal) =>
    proposal.value._tag === 'Direction' && (proposal.phase._tag === 'Accepted' || proposal.phase._tag === 'WaitingForOwner'))
  return html`<section class="review-stage" aria-label="Directions">
    ${cards.length ? html`<div class="review-grid">${proposals.map((proposal) => {
      const direction = proposal.phase._tag === 'Accepted' && proposal.phase.version.value._tag === 'Direction'
        ? proposal.phase.version.value : proposal.value._tag === 'Direction' ? proposal.value : undefined
      if (!direction) return null
      return html`<button class="review-card" key=${proposal.key} data-state=${proposal.phase._tag}
        onClick=${() => openDirection(proposal.key, 'read')}>
        <span class="review-card-top"><span class="chip review-state">${proposal.phase._tag}</span></span>
        <strong>${direction.name}</strong>
        <span class="review-description">${direction.summary}</span>
      </button>`
    })}</div>` : html`<p class="muted">No direction is accepted yet. The host drafts one during onboarding.</p>`}
  </section>`
}
