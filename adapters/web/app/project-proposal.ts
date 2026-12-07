import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { reviewEvidence } from './project-evidence.ts'
import { reviewInput } from './review-input.ts'
import { Result } from 'effect'
import {
  Rationale, proposalArtifactDiff, roleOf, type Of, type Project, type Proposal as ProjectProposal,
  type ProposalKey, type ProposalValue, type ReadPosition, type Refusal as ProjectRefusal,
  type ReviewFacts, type Submission,
} from '../../../core/schema/project.ts'
import { proposalMoves } from '../../../core/derived/project/review.ts'
import { staffingView } from './project-staffing.ts'
import type { ProposalReply } from './project-api.ts'
import { contractBasisWords } from '../../words/project.ts'

const nameIn = (value: object): string | undefined => {
  const name = (value as { readonly name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}
// The card's title names the value's own record. A Role proposal (4a) names its role; a value
// arm this page does not know yet still shows the name it carries.
export const proposalTitle = (project: Project, value: ProposalValue): string => {
  if (value._tag === 'Staffing') return 'Staffing'
  if (value._tag === 'Direction') return value.name
  if (value._tag === 'Contract') return 'Contract'
  if (value._tag === 'Responsibility') return roleOf(project, value.role)?.name ?? value.role
  if (value._tag === 'Role') return value.name
  if (value._tag === 'Settings') return 'Project settings'
  return nameIn(value) ?? 'Proposal'
}

// The review facts the host sends back stay on the proposal's card: every outcome and every
// finding, with the evidence that proves it. A card that waits for the owner and a card the host
// sent back read the same facts, so a finding is never dropped with the phase that carried it.
function ReviewFactsView({ facts }: {
  readonly facts: ReviewFacts
}) {
  return html`<section aria-label="Review facts">
    <h4>Review facts</h4>
    <ul>${facts.outcomes.map((outcome, index) => html`<li key=${index}>
      <strong>${outcome.criterion.name} · ${outcome._tag}</strong>
      <p>${outcome.criterion.text}</p>
      ${reviewEvidence({ evidence: outcome.evidence })}</li>`)}</ul>
    ${facts.findings.length ? html`<ul aria-label="Findings">${facts.findings.map((finding, index) => html`<li key=${index}>
      <p>${finding.text}</p>${reviewEvidence({ evidence: finding.evidence })}</li>`)}</ul>` : null}
  </section>`
}
export const reviewFactsView = (props: Parameters<typeof ReviewFactsView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ReviewFactsView} ...${props} key=${key} />`

const chipWords = (phase: ProjectProposal['phase']): string =>
  phase._tag === 'WaitingForOwner' ? 'Waiting for you'
    : phase._tag === 'Accepted' ? `Accepted · version ${phase.number}`
      : phase._tag === 'Drafting'
        ? phase.feedback._tag === 'Review' ? 'Sent back with review facts'
          : phase.feedback._tag === 'Owner' ? 'Sent back by you' : 'Draft'
        : ''

// A direction proposal shows its B18 artifact difference: what it adds and what it removes.
export const artifactChanges = (diff: ReturnType<typeof proposalArtifactDiff>) =>
  diff.added.length > 0 || diff.removed.length > 0
    ? html`<div class="artifact-changes" aria-label="Artifact changes">
        <h4>Artifact changes</h4>
        <ul>
          ${diff.added.map((artifact) => html`<li key=${'added:' + artifact.name}>
            + ${artifact.name} (${artifact.access}, ${artifact.count}) — ${artifact.summary}</li>`)}
          ${diff.removed.map((artifact) => html`<li key=${'removed:' + artifact.name}>
            - ${artifact.name} (${artifact.access}, ${artifact.count}) — ${artifact.summary}</li>`)}
        </ul>
      </div>`
    : null

// A proposal card reads the proposal the journal folded. The moves it offers are the proposal
// line's own submissions for the current phase; a direction keeps its summary and opens the
// shared full-width modal, and the review facts are shown with the evidence that proves them.
// A draft is shown too: the host's review facts stay readable and its proposer can send it again,
// so a review that breaks loses neither its findings nor the owner's way back to the host.
function ProposalCard({ proposal, project, read, submit, openDirection, stateWords }: {
  readonly proposal: ProjectProposal
  readonly project: Project
  readonly read: Of<typeof ReadPosition>
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly openDirection: (key: Of<typeof ProposalKey>) => void
  readonly stateWords?: (proposal: ProjectProposal) => string
}): ReturnType<typeof html> | null {
  const { phase } = proposal
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  if (phase._tag !== 'WaitingForOwner' && phase._tag !== 'Accepted' && phase._tag !== 'Drafting') return null
  const value = proposal.subject.value
  const actions = proposalMoves(project, proposal)
  const may = (move: string) => actions.some((action) => action.move === move)
  const title = proposalTitle(project, value)
  type OwnerMove = Extract<Submission, { line: 'Proposal'; move: 'accept' | 'remove' | 'sendBack' }>
  type Choice<M> = M extends OwnerMove ? Pick<M, 'move' | 'input'> : never
  const choose = async (choice: Choice<OwnerMove>) => {
    if (busy) return
    setBusy(true)
    try {
      const result = await submit({ ...choice, read, line: 'Proposal', key: proposal.key })
      setFailure(Result.isFailure(result) ? result.failure : null)
    } finally { setBusy(false) }
  }
  // A draft is the proposer's to send again. The page is the owner, so a Human proposer is the
  // only draft whose submit it may offer; the engine checks the same actor on the fold.
  const retry = async () => {
    if (busy || phase._tag !== 'Drafting') return
    setBusy(true)
    try {
      const result = await submit({ read, line: 'Proposal', key: proposal.key, move: 'submit', input: { value } })
      setFailure(Result.isFailure(result) ? result.failure : null)
    } finally { setBusy(false) }
  }
  return html`<article class="review-stage" id=${proposal.key}>
    <div class="review-card-top"><h3>${title}</h3>
      <span class="chip">${stateWords ? stateWords(proposal) : chipWords(phase)}</span></div>
    ${value._tag === 'Contract'
      ? html`<p>${proposal.subject._tag === 'Contract' ? 'Promises for ' + proposal.subject.parent : 'Promises between dependent parts'}</p>
        <ul aria-label="Contract promises">${value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
        ${value.basis._tag === 'Present'
          ? html`<p aria-label="Contract partition basis">Partition basis · ${contractBasisWords(project, value.basis)}</p>`
          : null}`
      : value._tag === 'Staffing' ? staffingView({ plan: value, project })
        : value._tag === 'Settings' ? html`<ul aria-label="Settings values">
          <li>Retry limit · ${value.retryLimit}</li>
          <li>Host wait · ${value.hostWait} minutes</li></ul>`
          : value._tag === 'Direction' ? html`<p>${value.summary}</p>
            ${artifactChanges(proposalArtifactDiff(proposal))}
            <button class="btn" type="button"
              onClick=${() => openDirection(proposal.key)}>Read direction</button>`
            : html`<p>${value.summary}</p><p>${value.introduction}</p><ul>${value.duties.map((duty) => html`<li>${duty}</li>`)}</ul>`}
    ${phase._tag === 'WaitingForOwner' ? html`
      <div class="review-actions" style=${{ display: 'flex', gap: '8px', alignItems: 'end', flexWrap: 'wrap' }}>
        ${may('accept') ? html`<button class="btn primary" disabled=${busy}
          onClick=${() => void choose({ move: 'accept', input: {} })}>Accept</button>` : null}
        ${may('remove') && proposal.subject._tag === 'Onboarding' ? html`<button class="btn" disabled=${busy}
          onClick=${() => void choose({ move: 'remove', input: {} })}>Remove</button>` : null}
        ${may('sendBack') ? reviewInput({ label: 'What should change?', action: 'Send back',
          onSubmit: (why: string) => choose({ move: 'sendBack', input: { why: Rationale.make(why) } }) }) : null}
      </div>
      ${proposal.subject._tag === 'Onboarding' ? null : reviewFactsView({ facts: phase.facts })}` : null}
    ${phase._tag === 'Drafting' ? html`
      ${phase.feedback._tag === 'Review' ? html`
        <p class="muted">The host sent this back. Read the findings, change the draft and send it again.</p>
        ${reviewFactsView({ facts: phase.feedback.facts })}` : null}
      ${phase.feedback._tag === 'Owner' ? html`<p class="muted">You sent this back: ${phase.feedback.why}</p>` : null}
      <div class="review-actions" style=${{ display: 'flex', gap: '8px', alignItems: 'end', flexWrap: 'wrap' }}>
        ${may('submit') && proposal.proposer._tag === 'Human' ? html`<button class="btn primary" disabled=${busy}
          onClick=${() => void retry()}>${proposal.subject._tag === 'Onboarding' ? 'Send it to the owner' : 'Send it for review'}</button>`
          : html`<p class="muted">The proposer ${proposal.subject._tag === 'Onboarding' ? 'sends the revised draft back to the owner' : 'sends the revised draft back to the host'}.</p>`}
      </div>` : null}
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </article>`
}
export const proposalCard = (props: Parameters<typeof ProposalCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ProposalCard} ...${props} key=${key} />`
