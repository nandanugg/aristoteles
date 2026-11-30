import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { ReviewEvidence } from './project-evidence.ts'
import { ReviewInput } from './review-input.ts'
import { Result } from 'effect'
import {
  Rationale, roleOf, type Of, type Project, type Proposal as ProjectProposal, type ProposalKey,
  type ProposalValue, type ReadPosition, type Refusal as ProjectRefusal, type Submission,
} from '../../../core/schema/project.ts'
import { DirectionBody } from './project-directions.ts'
import { proposalActions } from './model.ts'
import { StaffingView } from './project-staffing.ts'
import type { ProposalReply } from './project-api.ts'

const nameIn = (value: object): string | undefined => {
  const name = (value as { readonly name?: unknown }).name
  return typeof name === 'string' ? name : undefined
}
// The card's title names the value's own record. A value arm this page does not know yet (a
// Role proposal arrives with its own arm) still shows the name it carries.
const proposalTitle = (project: Project, value: ProposalValue): string => {
  if (value._tag === 'Staffing') return 'Staffing'
  if (value._tag === 'Direction') return value.name
  if (value._tag === 'Contract') return 'Contract'
  if (value._tag === 'Responsibility') return roleOf(project, value.role)?.name ?? value.role
  return nameIn(value) ?? 'Proposal'
}

// A proposal card reads the proposal the journal folded. The moves it offers are the proposal
// line's own submissions for the current phase; a direction shows its whole body through the
// shared DirectionBody, and the review facts are shown with the evidence that proves them.
export function ProposalCard({ proposal, project, read, submit, openDirection }: {
  readonly proposal: ProjectProposal
  readonly project: Project
  readonly read: Of<typeof ReadPosition>
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly openDirection?: (key: Of<typeof ProposalKey>, edit: boolean) => void
}): ReturnType<typeof html> | null {
  const { phase } = proposal
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<ProjectRefusal | null>(null)
  if (phase._tag !== 'WaitingForOwner' && phase._tag !== 'Accepted') return null
  const value = phase._tag === 'Accepted' ? phase.version.value : proposal.value
  const actions = proposalActions(proposal)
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
  return html`<article class="review-stage" id=${proposal.key}>
    <div class="review-card-top"><h3>${title}</h3>
      <span class="chip">${phase._tag === 'WaitingForOwner' ? 'Waiting for you' : `Accepted · version ${phase.version.number}`}</span></div>
    ${value._tag === 'Contract'
      ? html`<p>${proposal.subject._tag === 'Contract' ? 'Promises for ' + proposal.subject.parent : 'Promises between dependent parts'}</p>
        <ul aria-label="Contract promises">${value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
        ${value.basis._tag === 'Present' ? html`<p aria-label="Contract partition basis">Partition basis · ${JSON.stringify(value.basis)}</p>` : null}`
      : value._tag === 'Staffing' ? html`<${StaffingView} plan=${value} project=${project} />`
        : value._tag === 'Direction' ? html`<p>${value.summary}</p>
          <details><summary>Read the direction</summary><${DirectionBody} direction=${value} /></details>
          ${openDirection ? html`<button class="btn" onClick=${() => openDirection(proposal.key, false)}>Open the direction</button>` : null}`
          : html`<p>${value.summary}</p><p>${value.introduction}</p><ul>${value.duties.map((duty) => html`<li>${duty}</li>`)}</ul>`}
    ${phase._tag === 'WaitingForOwner' ? html`
      <div class="review-actions" style=${{ display: 'flex', gap: '8px', alignItems: 'end', flexWrap: 'wrap' }}>
        ${may('accept') ? html`<button class="btn primary" disabled=${busy}
          onClick=${() => void choose({ move: 'accept', input: {} })}>Accept</button>` : null}
        ${may('remove') && proposal.subject._tag === 'Onboarding' ? html`<button class="btn" disabled=${busy}
          onClick=${() => void choose({ move: 'remove', input: {} })}>Remove</button>` : null}
        ${may('sendBack') ? html`<${ReviewInput} label="What should change?" action="Send back"
          onSubmit=${(why: string) => choose({ move: 'sendBack', input: { why: Rationale.make(why) } })} />` : null}
      </div>
      <section aria-label="Review facts">
        <h4>Review facts</h4>
        <ul>${phase.facts.outcomes.map((outcome, index) => html`<li key=${index}>
          <strong>${outcome.rule.name} · ${outcome._tag}</strong>
          <p>${outcome.rule.text}</p>
          <${ReviewEvidence} evidence=${outcome.evidence} /></li>`)}</ul>
        ${phase.facts.findings.length ? html`<ul aria-label="Findings">${phase.facts.findings.map((finding, index) => html`<li key=${index}>
          <p>${finding.text}</p><${ReviewEvidence} evidence=${finding.evidence} /></li>`)}</ul>` : null}
      </section>` : null}
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </article>`
}
