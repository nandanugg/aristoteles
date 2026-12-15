import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { reviewEvidence } from './project-evidence.ts'
import {
  Name, proposalArtifactDiff, roleOf, type Of, type Project, type Proposal as ProjectProposal,
  type ProposalKey, type ProposalValue, type ReviewCriterion, type ReviewFacts,
} from '../../../core/schema/project.ts'
import { taskProblemWords } from '../../../core/derived/project/owner-waits.ts'
import { guidanceDiff, latestDirection } from '../../../core/derived/project/guidance-changes.ts'
import { staffingView } from './project-staffing.ts'
import { modal } from './modal.ts'
import { contractBasisWords, taskCriterionWords, tellHostWords } from '../../words/project.ts'
import { summaryView } from './summary.ts'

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
  if (value._tag === 'Responsibility') return roleOf(project.roles, value.role)?.name ?? value.role
  if (value._tag === 'Role') return value.name
  if (value._tag === 'Removed') return `Remove ${roleOf(project.roles, value.role)?.name ?? value.role}`
  if (value._tag === 'Settings') return 'Project settings'
  return nameIn(value) ?? 'Proposal'
}

// A review criterion's owner-facing view: a standard shows its summary; a rule or direction
// criterion its brief; a contract promise its text.
const criterionOwner = (criterion: ReviewCriterion): ReturnType<typeof html> | string =>
  criterion._tag === 'Standard' ? summaryView({ summary: criterion.summary })
    : criterion._tag === 'Contract' ? String(criterion.text)
      : String(criterion.brief)
const quotedCriterion = (criterion: ReviewCriterion): ReturnType<typeof html> | string =>
  criterion._tag === 'Standard' ? summaryView({ summary: criterion.summary }) : `"${criterionOwner(criterion)}"`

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
      <p>${criterionOwner(outcome.criterion)}</p>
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
            + ${artifact.name} (${artifact.access}, ${artifact.count})</li>`)}
          ${diff.removed.map((artifact) => html`<li key=${'removed:' + artifact.name}>
            - ${artifact.name} (${artifact.access}, ${artifact.count})</li>`)}
        </ul>
      </div>`
    : null

export const riskWords = (risk: { readonly _tag: 'Minor' } | { readonly _tag: 'Major'; readonly why: string }): string =>
  risk._tag === 'Major' ? `Major — ${risk.why}` : 'Minor'

// The owner's decision on one guidance fix: the board shows the reviewer's judgement and facts
// without opening the whole direction, and the modal shows what the fix changes against the
// guidance the project has now. The page is read-only: the owner tells the host what to decide.
function FixReview({ proposal, project, guidance }: {
  readonly proposal: ProjectProposal
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
}) {
  const [open, setOpen] = useState(false)
  const subject = proposal.subject
  const phase = proposal.phase
  if (subject._tag !== 'Fix' || phase._tag !== 'WaitingForOwner') return null
  const task = project.tasks.get(subject.task)
  const reviewed = phase.review._tag === 'Reviewed' ? phase.review : undefined
  const before = task === undefined ? undefined : latestDirection(project, guidance, task.direction, proposal.key)
  const change = task === undefined || before === undefined || subject.value._tag !== 'Direction'
    ? undefined : guidanceDiff(project, task, before, { ...before, value: subject.value })
  const judgement = reviewed === undefined
    ? 'Guidance fix · waiting for you'
    : `Guidance fix · ${riskWords(reviewed.risk)}`
  // A rewrite is one change, not an addition beside a removal. The paired sides stay in the
  // engine's diff for its recheck; here they are shown once as was/now.
  const rewrittenNow = new Set(change?.rewritten.map(({ now }) => JSON.stringify(now)) ?? [])
  const rewrittenWas = new Set(change?.rewritten.map(({ was }) => JSON.stringify(was)) ?? [])
  const added = change?.changed.filter((criterion) => !rewrittenNow.has(JSON.stringify(criterion))) ?? []
  const removed = change?.removed.filter((criterion) => !rewrittenWas.has(JSON.stringify(criterion))) ?? []
  const changeBody = task === undefined ? null
    : subject.value._tag !== 'Direction' ? (subject.value._tag === 'Staffing'
      ? staffingView({ plan: subject.value, project })
      : html`<p>${subject.value._tag === 'Settings'
        ? 'The project settings change.' : subject.value._tag === 'Responsibility' || subject.value._tag === 'Role'
          ? summaryView({ summary: subject.value.summary }) : 'The guidance changes.'}</p>`)
      : change === undefined ? null : html`
        <section aria-label="Guidance change">
          <h4>Changed rules</h4>
          ${change.rewritten.length ? html`<ul aria-label="Rewritten rules">${change.rewritten.map((pair, index) =>
            html`<li key=${'rewritten:' + index} class="criterion-rewrite">
              <strong>${taskCriterionWords(project, task, pair.now)}</strong>
              <p class="muted">was: ${quotedCriterion(pair.was)}</p>
              <p class="muted">now: ${quotedCriterion(pair.now)}</p></li>`)}</ul>` : null}
          ${added.length ? html`<ul>${added.map((criterion, index) =>
            html`<li key=${'added:' + index}>${taskCriterionWords(project, task, criterion)} · ${criterionOwner(criterion)}</li>`)}</ul>`
            : change.rewritten.length ? null : html`<p class="muted">No rule is added or rewritten.</p>`}
          <h4>Removed rules</h4>
          ${removed.length ? html`<ul>${removed.map((criterion, index) =>
            html`<li key=${'removed:' + index}>${taskCriterionWords(project, task, criterion)} · ${criterionOwner(criterion)}</li>`)}</ul>`
            : html`<p class="muted">No rule is removed.</p>`}
          <p class="muted">${change.unaffected.length} other ${change.unaffected.length === 1 ? 'rule' : 'rules'} unchanged.</p>
        </section>`
  return html`<div class="owed turn-fix">
    <div class="owed-words">
      <p class="decision">${judgement}</p>
      <p class="muted" title=${task?.key ?? subject.task}>on ${task?.name ?? 'the raised task'}</p>
      ${task ? taskProblemWords(task).slice(1).map((words, at) =>
        html`<p key=${at} class="muted">${words}</p>`) : null}
      <p class="muted tell-host">${tellHostWords('decide')}</p>
    </div>
    <div class="wait-acts"><button class="btn primary" onClick=${() => setOpen(true)}>Review the fix</button></div>
    ${open ? modal({
      title: Name.make('Guidance fix'), kind: Name.make('wide'), headingAside: null, onClose: () => setOpen(false),
      children: html`<p class="decision">${judgement}</p>
        ${task ? html`<p title=${task.key}><strong>${task.name}</strong></p>
          <section aria-label="Why this fix"><h4>Why this fix</h4>
            ${taskProblemWords(task).map((words, at) => html`<p key=${at}>${words}</p>`)}</section>` : null}
        ${changeBody}
        ${artifactChanges(proposalArtifactDiff(project, guidance, proposal))}
        ${reviewed ? reviewFactsView({ facts: reviewed.facts }) : null}
        <p class="muted tell-host">${tellHostWords('decide')}</p>`,
    }) : null}
  </div>`
}
export const fixReview = (props: Parameters<typeof FixReview>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${FixReview} ...${props} key=${key} />`

function ProposalCard({ proposal, project, guidance, openDirection, stateWords }: {
  readonly proposal: ProjectProposal
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly openDirection: (key: Of<typeof ProposalKey>) => void
  readonly stateWords?: (proposal: ProjectProposal) => string
}): ReturnType<typeof html> | null {
  const { phase } = proposal
  if (phase._tag !== 'WaitingForOwner' && phase._tag !== 'Accepted' && phase._tag !== 'Drafting') return null
  const value = proposal.subject.value
  const title = proposalTitle(project, value)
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
          : value._tag === 'Direction' ? html`<div>${summaryView({ summary: value.summary })}</div>
            ${artifactChanges(proposalArtifactDiff(project, guidance, proposal))}
            <button class="btn" type="button"
              onClick=${() => openDirection(proposal.key)}>Read direction</button>`
            : value._tag === 'Removed' ? html`<p>Remove role ${roleOf(project.roles, value.role)?.name ?? value.role}.</p>
              <p>${value.why}</p>`
            : html`<div>${summaryView({ summary: value.summary })}</div><p>${value.introduction}</p><ul>${value.duties.map((duty) => html`<li>${duty}</li>`)}</ul>`}
    ${phase._tag === 'WaitingForOwner' ? html`
      ${phase.review._tag === 'Reviewed' ? html`
        <p class="muted review-judgement">Reviewed · ${riskWords(phase.review.risk)}</p>
        ${reviewFactsView({ facts: phase.review.facts })}` : null}
      <p class="muted tell-host">${tellHostWords('decide')}</p>` : null}
    ${phase._tag === 'Drafting' ? html`
      ${phase.feedback._tag === 'Review' ? html`
        <p class="muted">The host sent this back.</p>
        <p class="muted review-judgement">Reviewed · ${riskWords(phase.feedback.risk)}</p>
        ${reviewFactsView({ facts: phase.feedback.facts })}` : null}
      ${phase.feedback._tag === 'Owner' ? html`<p class="muted">You sent this back: ${phase.feedback.why}</p>` : null}
      <p class="muted tell-host">${tellHostWords('change')}</p>` : null}
  </article>`
}
export const proposalCard = (props: Parameters<typeof ProposalCard>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ProposalCard} ...${props} key=${key} />`
