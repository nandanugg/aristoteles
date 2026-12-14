import { html } from 'htm/preact'
import { useState } from 'preact/hooks'
import { Result, Schema } from 'effect'

import { questionsFor } from '../../../core/derived/project/next-step.ts'
import { onboardingProposals, onboardingSteps } from '../../../core/derived/project/onboarding-step.ts'
import {
  Answer, Name, ProposalKey, ProposalValue, Rationale, StaffingPlan, acceptedDirections, responsibilityOf, roleOf, rolesOf,
  staffOf, staffingVersion, validateStaffing, type Of, type Project, type Proposal, type Role, type Submission,
  type StaffingPlan as ProjectStaffing,
} from '../../../core/schema/project.ts'
import { randomKey } from './keys.ts'
import { modal } from './modal.ts'
import { questionAnswerSubmission, questionCard } from './project-question.ts'
import { reviewInput } from './review-input.ts'
import { proposalStateWords, summaryWords } from '../../words/project.ts'
import { actCard } from './project-act.ts'
import { activationPanel } from './project-activation.ts'
import { proposalCard, proposalTitle } from './project-proposal.ts'
import { roleKindWords, roleModel, subagentLimit, subagentRolesWords } from './model.ts'
import { roleIcon } from './role-icon.ts'
import { summaryView } from './summary.ts'
import { staffingView } from './project-staffing.ts'
import type { ProposalReply } from './project-api.ts'
import type { ScreenProps } from './project-shell.ts'

type Step = ReturnType<typeof onboardingSteps>['steps'][number]
type ProposalStep = Extract<Step, 'Direction' | 'Role' | 'Staffing'>

const stepTitle = (step: Step): string => step === 'Direction' ? 'Directions'
  : step === 'Role' ? 'Roles' : step === 'Staffing' ? 'Staffing' : 'Activation'
const roleLabel = (project: Project, role: Role): string => roleKindWords(project, role) === 'Host' ? 'Host'
  : roleKindWords(project, role) === 'Pipeline' ? 'Pipeline role' : role.name
// The old principle tags: each accepted standard whose scope names this role (or everyone),
// with the standard's owner summary as the hover question.
const principlesFor = (project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, role: Role) => {
  const seen = new Set<string>()
  return acceptedDirections(project, guidance).flatMap((version) => version.value._tag !== 'Direction' ? [] :
    version.value.standards.flatMap((standard) => {
      const scope = standard.scope
      const applies = scope._tag === 'Everywhere' ||
        (scope.role._tag === 'Anyone' || scope.role.key === role.key)
      if (!applies || seen.has(String(standard.name))) return []
      seen.add(String(standard.name))
      return [{ name: standard.name, summary: standard.summary }]
    }))
}
const waiting = (proposals: readonly Proposal[]) =>
  proposals.filter(({ phase }) => phase._tag === 'WaitingForOwner')
// Accept all is offered only when a proposal waits and nothing in the step is still being
// drafted or reviewed; the old cards blocked it the same way.
const mayAcceptAll = (proposals: readonly Proposal[]) =>
  waiting(proposals).length > 0 && proposals.every(({ phase }) =>
    phase._tag === 'WaitingForOwner' || phase._tag === 'Accepted' || phase._tag === 'Removed') &&
  proposals.every((proposal) => ![...proposal.questions.values()].some((question) => question.state._tag === 'Open'))

// One proposal's questions, in the modal that shows the proposal, so a question sits on the
// card it asks about. A project-owned question is the only one that shows above the tabs.
const questionCards = (project: Project, proposal: Proposal, submit: (submission: Submission) => Promise<ProposalReply>) =>
  [...proposal.questions.values()].filter((question) => question.state._tag === 'Open').map((question) =>
    questionCard({ key: question.changedIn, question, owner: { _tag: 'Proposal', key: proposal.key },
      project, read: project.read,
      submit: async (submission: Submission) => {
        const result = await submit(submission)
        return Result.isFailure(result) ? result.failure : null
      } }))

// A relayed act belongs on the card of the record it changes: its move's line and key name
// that record. A proposal modal shows the asks that accept or send back this proposal; the
// activation step shows the project's own start ask.
const proposalActs = (project: Project, proposal: Proposal) =>
  [...project.acts.values()].filter((act) =>
    (act.move._tag === 'Accept' || act.move._tag === 'SendBack') && act.move.proposal === proposal.key ||
    act.move._tag === 'Answer' && act.move.owner._tag === 'Proposal' && act.move.owner.key === proposal.key)

function ProposalModal({ proposalKey, project, guidance, submit, onClose }: {
  readonly proposalKey: Of<typeof ProposalKey>
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly onClose: () => void
}) {
  const proposal = project.proposals.get(proposalKey)
  if (proposal === undefined) return null
  return modal({
    title: Name.make(proposalTitle(project, proposal.subject.value)), kind: Name.make('wide'), headingAside: null, onClose,
    children: html`<div class="review-detail">
      ${proposalCard({ proposal, project, guidance, read: project.read, submit, openDirection: () => {}, stateWords: proposalStateWords })}
      ${questionCards(project, proposal, submit).length ? html`<section class="review-questions" aria-label="Questions">
        ${questionCards(project, proposal, submit)}</section>` : null}
      ${proposalActs(project, proposal).map((act) => actCard({
        act, project, read: project.read, submit }, act.key))}
    </div>`,
  })
}

// The old direction card: its name, summary, the standards and stages it carries, its
// accepted version and basis. It has no edit or add button; Send back is the edit.
function DirectionStep({ project, onDirection, onAccept, onNext, settled }: {
  readonly project: Project
  readonly onDirection: (key: Of<typeof ProposalKey>) => void
  readonly onAccept: () => void
  readonly onNext: () => void
  readonly settled: boolean
}) {
  const proposals = onboardingProposals(project, 'Direction')
  return html`<section class="review-stage" aria-label="Directions">
    <header class="review-heading"><div><h2>Review the directions</h2>
      ${proposals.length ? html`<p>Review the draft directions for this repository.</p>` : ''}</div></header>
    ${proposals.length ? html`<div class="review-grid">${proposals.map((proposal) => {
      const value = proposal.subject.value
      if (value._tag !== 'Direction') return null
      const state = proposalStateWords(proposal)
      const open = [...proposal.questions.values()].find((question) => question.state._tag === 'Open')
      const loading = proposal.phase._tag === 'Drafting' || proposal.phase._tag === 'Reviewing'
      const title = loading ? 'Assessing new direction…' : value.name
      return html`<button class="review-card" key=${proposal.key} id=${proposal.key} data-state=${proposal.phase._tag}
        onClick=${() => onDirection(proposal.key)}>
        <span class="review-card-top"><span class="chip review-state" data-state=${state}>${state}</span></span>
        <strong>${title}</strong>
        ${open ? html`<span class="review-description">${open.text}</span>`
          : loading ? null : html`<span class="review-description">${summaryView({ summary: value.summary })}</span>`}
        ${loading ? html`<div class="review-progress" role="progressbar" aria-label=${state}></div>` : null}
      </button>`
    })}</div>`
      : html`<div class="review-empty" role="status"><span>Analyzing your project directory…</span>
        <div class="review-progress" aria-hidden="true"></div></div>`}
    ${proposals.length ? html`<footer class="review-footer">
      ${settled
        ? html`<button class="btn primary" onClick=${onNext}>Continue to roles</button>`
        : html`<button class="btn primary" disabled=${!mayAcceptAll(proposals)} onClick=${onAccept}>Accept all</button>`}
    </footer>` : null}
  </section>`
}

// A question or a revision in progress on a role, from the Role and Responsibility proposals
// that name it. A new role is a Role proposal not yet accepted; it shows as its own card.
const heldBy = (project: Project, role: Role) => onboardingProposals(project, 'Role').filter((proposal) => {
  const value = proposal.subject.value
  return value._tag === 'Responsibility' ? value.role === role.key
    : value._tag === 'Role' && 'role:' + proposal.key.slice('proposal:'.length) === role.key
})

function RoleStep({ project, guidance, onRole, onNewRole, onAccept, onNext, settled }: {
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly onRole: (role: Role) => void
  readonly onNewRole: (proposal: Proposal) => void
  readonly onAccept: () => void
  readonly onNext: () => void
  readonly settled: boolean
}) {
  const proposals = onboardingProposals(project, 'Role')
  const roles = rolesOf(project)
  const newRoles = proposals.filter((proposal) => proposal.subject.value._tag === 'Role' &&
    proposal.phase._tag !== 'Accepted' && proposal.phase._tag !== 'Removed')
  return html`<section class="review-stage" aria-label="Roles">
    <header class="review-heading"><div><h2>Review the roles</h2>
      <p>Check who does the work and who reviews it.</p></div></header>
    <div class="review-grid">
      ${roles.map((role) => {
        const responsibility = (responsibilityOf(project, role.key) ?? role.responsibility).value
        const related = heldBy(project, role)
        const open = related.some((proposal) => [...proposal.questions.values()].some((question) => question.state._tag === 'Open'))
        const awaiting = related.some(({ phase }) => phase._tag === 'WaitingForOwner')
        const revising = related.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')
        const state = open ? 'Question' : awaiting ? 'Ready' : revising ? 'Revising' : 'Accepted'
        const staff = staffOf(project, role.key)
        return html`<button class="review-card" key=${role.key} data-state=${state} onClick=${() => onRole(role)}>
          <span class="review-card-top"><span class="chip review-state" data-state=${state}>${state}</span>
            ${roleKindWords(project, role) === 'Work' ? null : html`<span class="muted">Built in</span>`}</span>
          <span class="review-card-head">${roleIcon({ icon: role.icon, name: role.name })}<strong>${roleLabel(project, role)}</strong></span>
          <span class="review-description">${summaryView({ summary: responsibility.summary })}</span>
          ${staff ? html`<span class="muted">Model · ${roleModel(staff, role.key)} · Allowed subagents · ${subagentLimit(staff)}${staff.subagents._tag === 'Present'
            ? ` · ${subagentRolesWords(project, staff)}` : ''}</span>` : null}
          ${principlesFor(project, guidance, role).length ? html`<div class="review-tags">
            ${principlesFor(project, guidance, role).map((principle) => html`<span class="chip" key=${principle.name}
              title=${summaryWords(principle.summary)}>${principle.name}</span>`)}</div>` : null}
          ${revising ? html`<div class="review-progress" role="progressbar" aria-label="Revising role"></div>` : null}
        </button>`
      })}
      ${newRoles.map((proposal) => {
        const value = proposal.subject.value
        if (value._tag !== 'Role') return null
        const state = proposalStateWords(proposal)
        const loading = proposal.phase._tag === 'Drafting'
        return html`<button class="review-card" key=${proposal.key} id=${proposal.key} data-state=${proposal.phase._tag}
          onClick=${() => onNewRole(proposal)}>
          <span class="review-card-top"><span class="chip review-state" data-state=${state}>${state}</span></span>
          <span class="review-card-head">${roleIcon({ icon: value.icon, name: value.name })}
            <strong>${loading ? 'Assessing new role…' : value.name}</strong></span>
          <span class="review-description">${summaryView({ summary: value.summary })}</span>
          ${loading ? html`<div class="review-progress" role="progressbar" aria-label="Assessing role"></div>` : null}
        </button>`
      })}
    </div>
    ${roles.length === 0 && newRoles.length === 0
      ? html`<p class="review-empty" role="status">The host is drafting the roles.</p>` : null}
    <footer class="review-footer">
      ${settled
        ? html`<button class="btn primary" onClick=${onNext}>Continue to staffing</button>`
        : html`<button class="btn primary" disabled=${!mayAcceptAll(proposals)} onClick=${onAccept}>Accept all</button>`}
    </footer>
  </section>`
}

// The role modal renders the Role record and its responsibility version, its questions, the
// directions that name it, and the existing responsibility proposal form. The owner edits a
// role by sending a Responsibility proposal, never by changing the record.
function RoleModal({ role, project, guidance, submit, openDirection, onClose }: {
  readonly role: Role
  readonly project: Project
  readonly guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly openDirection: (key: Of<typeof ProposalKey>) => void
  readonly onClose: () => void
}) {
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const responsibility = (responsibilityOf(project, role.key) ?? role.responsibility).value
  const related = heldBy(project, role)
  const waitingRelated = related.find(({ phase }) => phase._tag === 'WaitingForOwner')
  const questions = related.flatMap((proposal) =>
    [...proposal.questions.values()].filter((question) => question.state._tag === 'Open')
      .map((question) => ({ question, proposal })))
  const directions = acceptedDirections(project, guidance).flatMap((version) => {
    const value = version.value
    if (value._tag !== 'Direction') return []
    const names = value.stages.some((stage) => stage.role === role.key) ||
      value.standards.some((standard) => standard.scope._tag === 'Where' &&
        standard.scope.role._tag === 'Role' && standard.scope.role.key === role.key)
    if (!names) return []
    const proposal = [...project.proposals.values()].find((candidate) =>
      candidate.phase._tag === 'Accepted' && candidate.phase.acceptedIn === version.acceptedIn &&
      candidate.subject.value._tag === 'Direction')
    return proposal ? [{ proposal, name: value.name }] : []
  })
  return modal({
    title: Name.make(roleLabel(project, role)), kind: Name.make('onboarding-modal'), headingAside: null, onClose,
    children: html`<div class="review-detail">
      <div class="role-modal-head">${roleIcon({ icon: role.icon, name: role.name })}
        <strong>${roleLabel(project, role)}</strong></div>
      <p class="role-responsibility">${summaryView({ summary: responsibility.summary })}</p>
      <p class="muted">${responsibility.introduction}</p>
      <ul>${responsibility.duties.map((duty) => html`<li key=${duty}>${duty}</li>`)}</ul>
      ${staffOf(project, role.key) ? html`<p class="muted">Model · ${roleModel(staffOf(project, role.key)!, role.key)} ·
        Allowed subagents · ${subagentLimit(staffOf(project, role.key)!)}${staffOf(project, role.key)!.subagents._tag === 'Present'
          ? ` · ${subagentRolesWords(project, staffOf(project, role.key)!)}` : ''}</p>` : null}
      ${principlesFor(project, guidance, role).length ? html`<div class="review-tags">
        ${principlesFor(project, guidance, role).map((principle) => html`<details class="principle-tag" key=${principle.name}>
          <summary class="chip" title=${summaryWords(principle.summary)}>${principle.name}</summary>
          <div>${summaryView({ summary: principle.summary })}</div></details>`)}</div>` : null}
      ${related.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')
        ? html`<p class="muted" role="status">The host is revising this role.</p>` : null}
      ${directions.length ? html`<section><h3>Directions</h3><div class="review-tags">
        ${directions.map(({ proposal, name }) => html`<button class="btn" key=${proposal.key}
          onClick=${() => openDirection(proposal.key)}>${name}</button>`)}</div></section>` : null}
      ${questions.length ? html`<section class="review-questions" aria-label="Questions">
        ${questions.map(({ question, proposal }) => question.expects._tag === 'ShortAnswer' || question.expects._tag === 'Markdown'
          ? html`<div key=${question.changedIn} class="review-question">
              <p class="role-question-text">${question.text}</p>
              ${reviewInput({ label: 'Answer in your own words', action: 'Send words', onSubmit: async (words) => {
                const result = await submit(questionAnswerSubmission(
                  { owner: { _tag: 'Proposal', key: proposal.key }, key: question.key },
                  project.read, Schema.decodeUnknownSync(Answer)({
                    _tag: question.expects._tag, text: words,
                  })))
                setFailure(Result.isFailure(result) ? result.failure.why : null)
              } })}
            </div>`
          : questionCard({ key: question.changedIn, question, owner: { _tag: 'Proposal', key: proposal.key },
            project, read: project.read,
            submit: async (submission: Submission) => {
              const result = await submit(submission)
              return Result.isFailure(result) ? result.failure : null
            } }))}
      </section>` : null}
      ${waitingRelated
        ? reviewInput({ label: 'What should change?', action: 'Revise', onSubmit: async (why) => {
          const result = await submit({ read: project.read, line: 'Proposal', key: waitingRelated.key,
            _tag: 'sendBack', move: 'sendBack', input: { why: Rationale.make(why) } })
          setFailure(Result.isFailure(result) ? result.failure.why : null)
        } })
        : related.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')
          ? null
          : html`<form onSubmit=${async (event: SubmitEvent) => {
            event.preventDefault()
            const form = event.currentTarget
            if (!(form instanceof HTMLFormElement) || busy) return
            const fields = new FormData(form)
            const points = String(fields.get('points') ?? '').split('\n').map((point) => point.trim()).filter(Boolean)
            const value = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })({
              _tag: 'Responsibility', role: role.key, icon: fields.get('icon'),
              summary: { lead: fields.get('lead'), points },
              introduction: fields.get('introduction'),
              duties: String(fields.get('duties') ?? '').split('\n').map((duty) => duty.trim()).filter(Boolean),
            })
            if (Result.isFailure(value) || value.success._tag !== 'Responsibility') {
              setFailure('Supply an icon URL, a summary lead, at least one point, an introduction and at least one duty.')
              return
            }
            const key = ProposalKey.make(randomKey('proposal'))
            setBusy(true)
            try {
              const opened = await submit({ read: project.read, line: 'Proposal', key, _tag: 'open', move: 'open',
                input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: value.success } })
              if (Result.isFailure(opened)) { setFailure(opened.failure.why); return }
              const sent = await submit({ read: opened.success.read, line: 'Proposal', key, _tag: 'submit', move: 'submit',
                input: { value: value.success, risk: { _tag: 'None' } } })
              setFailure(Result.isFailure(sent) ? sent.failure.why : null)
            } finally { setBusy(false) }
          }}>
            <h3>What should change?</h3>
            <label class="field">Icon URL<input name="icon" type="url" value=${role.icon} required /></label>
            <label class="field">Lead<input name="lead" value=${responsibility.summary.lead} required /></label>
            <label class="field">Points<textarea name="points" required>${responsibility.summary.points.join('\n')}</textarea></label>
            <label class="field">Introduction<textarea name="introduction" required>${responsibility.introduction}</textarea></label>
            <label class="field">Duties<textarea name="duties" required>${responsibility.duties.join('\n')}</textarea></label>
            <button class="btn primary" disabled=${busy}>Revise</button>
          </form>`}
      ${failure ? html`<p role="alert">${failure}</p>` : null}
    </div>`,
  })
}

// The staffing step: the old Host's proposed arrangement when a staffing proposal waits, drawn
// as the role-to-staff graph and its cost; then Accept all and the confirmation. The editor is
// secondary, behind New staff. With no proposal and no accepted plan it is the drafting state.
function StaffingStep({ project, submit, onAccept }: {
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly onAccept: () => void
}) {
  const proposals = onboardingProposals(project, 'Staffing')
  const waitingProposal = waiting(proposals)[0]
  const draft = proposals.find(({ phase }) => phase._tag === 'Drafting')
  const reviewing = proposals.some(({ phase }) => phase._tag === 'Reviewing')
  const version = staffingVersion(project)
  const plan = waitingProposal?.subject.value._tag === 'Staffing'
    ? waitingProposal.subject.value : project.staffing
  const proposed = waitingProposal !== undefined || version === undefined
  // B68: the host proposes the staffing; the opening plan is not the owner's to send.
  const opening = waitingProposal === undefined && version === undefined
  const roleKeys = rolesOf(project).map((role) => role.key)
  const assigned = [...plan.staff.values()].flatMap((staff) => staff.roles)
  const gate = assigned.length !== roleKeys.length || new Set(assigned).size !== assigned.length
    ? 'Assign each project role exactly once.'
    : [...plan.staff.values()].some((staff) =>
      staff.roles.some((key) => {
        const role = roleOf(project.roles, key)
        return role !== undefined && roleKindWords(project, role) !== 'Work' &&
          (staff.subagents._tag === 'None' || !staff.subagents.roles.includes(key))
      }))
      ? 'Host and pipeline each need access to a subagent.'
      : null
  const questionProposal = waitingProposal ?? draft ?? proposals.find(({ phase }) => phase._tag === 'Reviewing')
  const questions = questionProposal
    ? [...questionProposal.questions.values()].filter((question) => question.state._tag === 'Open')
    : []
  const send = async (value: ProjectStaffing): Promise<string | null> => {
    if ([...value.staff.values()].some((member) => member.roles.length === 0))
      return 'Assign every staff at least one role.'
    const checked = validateStaffing(project, value, 'submit')
    if (Result.isFailure(checked)) return checked.failure.why
    const decoded = Schema.decodeUnknownResult(ProposalValue, { onExcessProperty: 'error' })({
      ...Schema.encodeSync(StaffingPlan)(value), _tag: 'Staffing',
    })
    if (Result.isFailure(decoded) || decoded.success._tag !== 'Staffing')
      return 'The plan is not a checked staffing plan yet.'
    const key = draft?.key ?? ProposalKey.make(randomKey('proposal'))
    if (draft) {
      const sent = await submit({ read: project.read, line: 'Proposal', key, _tag: 'submit', move: 'submit',
        input: { value: decoded.success, risk: { _tag: 'None' } } })
      return Result.isFailure(sent) ? sent.failure.why : null
    }
    const opened = await submit({ read: project.read, line: 'Proposal', key, _tag: 'open', move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: decoded.success } })
    if (Result.isFailure(opened)) return opened.failure.why
    const sent = await submit({ read: opened.success.read, line: 'Proposal', key, _tag: 'submit', move: 'submit',
      input: { value: decoded.success, risk: { _tag: 'None' } } })
    return Result.isFailure(sent) ? sent.failure.why : null
  }
  return html`<section class="review-stage staffing-stage" aria-label="Staffing">
    <header class="review-heading"><div><h2>Staffing</h2></div></header>
    ${gate ? html`<p class="error" role="status">${gate}</p>` : null}
    ${proposed ? html`<p class="staffing-proposal muted">Host’s proposed arrangement</p>
      ${staffingView({ plan, project, onSend: opening ? undefined : send })}
      ${opening ? html`<p class="muted" role="status">The host proposes the staffing.</p>` : null}`
      : html`${staffingView({ plan, project, onSend: send })}
        <p class="staffing-saved muted" role="status">Staffing confirmed · the staffing plan is accepted</p>`}
    ${reviewing ? html`<p class="muted" role="status">A staffing change is with the host for review.</p>` : null}
    ${draft ? html`<p class="muted" role="status">A staffing change is a draft; edit and send it again.</p>` : null}
    ${questions.length ? html`<section class="review-questions" aria-label="Questions">
      ${questions.map((question) => questionCard({
        key: question.changedIn, question, owner: { _tag: 'Proposal', key: questionProposal!.key },
        project, read: project.read,
        submit: async (submission: Submission) => {
          const result = await submit(submission)
          return Result.isFailure(result) ? result.failure : null
        },
      }))}</section>` : null}
    <footer class="review-footer">
      ${waitingProposal
        ? html`<button class="btn primary" disabled=${!mayAcceptAll(proposals)} onClick=${onAccept}>Accept all</button>`
        : null}
    </footer>
  </section>`
}

// Accept every proposal of a step that waits for the owner, one at a time. Each accepted read
// is the basis of the next; a refusal is shown and the remaining proposals are still tried.
export async function acceptStep(
  project: Project,
  submit: (submission: Submission) => Promise<ProposalReply>,
  proposals: readonly Proposal[],
  next: () => void,
): Promise<readonly Of<typeof Rationale>[]> {
  let read = project.read
  const failures: Of<typeof Rationale>[] = []
  for (const proposal of waiting(proposals)) {
    const result = await submit({ read, line: 'Proposal', key: proposal.key, _tag: 'accept', move: 'accept', input: {} })
    if (Result.isFailure(result)) {
      failures.push(Rationale.make(`${proposalTitle(project, proposal.subject.value)}: ${result.failure.why}`))
      continue
    }
    read = result.success.read
  }
  if (failures.length === 0) next()
  return failures
}

function AcceptanceModal({ step, project, submit, onDone, onClose }: {
  readonly step: ProposalStep
  readonly project: Project
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly onDone: () => void
  readonly onClose: () => void
}) {
  const [failure, setFailure] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const proposals = onboardingProposals(project, step)
  const label = stepTitle(step)
  return modal({
    title: Name.make(`Accept all ${label.toLowerCase()}`), kind: Name.make('wide'), headingAside: null, onClose,
    children: html`<div class="review-detail">
      <p>Accept the reviewed drafts and continue to ${step === 'Direction' ? 'roles' : step === 'Role' ? 'staffing' : 'activation'}.</p>
      <div class="modal-foot"><button class="btn" onClick=${onClose}>Cancel</button>
        <button class="btn primary" disabled=${busy} onClick=${async () => {
          setBusy(true)
          try {
            const failures = await acceptStep(project, submit, proposals, onDone)
            setFailure(failures.length ? failures.join(' ') : null)
            if (failures.length === 0) onClose()
          } finally { setBusy(false) }
        }}>Accept all</button></div>
      ${failure ? html`<p role="alert">${failure}</p>` : null}
    </div>`,
  })
}

export const directionStep = (props: Parameters<typeof DirectionStep>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${DirectionStep} ...${props} key=${key} />`
export const roleStep = (props: Parameters<typeof RoleStep>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RoleStep} ...${props} key=${key} />`
export const staffingStep = (props: Parameters<typeof StaffingStep>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${StaffingStep} ...${props} key=${key} />`
export const roleModal = (props: Parameters<typeof RoleModal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${RoleModal} ...${props} key=${key} />`
export const proposalModal = (props: Parameters<typeof ProposalModal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${ProposalModal} ...${props} key=${key} />`
export const acceptanceModal = (props: Parameters<typeof AcceptanceModal>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${AcceptanceModal} ...${props} key=${key} />`

function OnboardingView({ project, history, submit, markerFiles, openDirection }: Pick<ScreenProps,
  'project' | 'history' | 'submit' | 'markerFiles' | 'openDirection'>): ReturnType<typeof html> {
  const steps = onboardingSteps(project)
  const [chosen, setChosen] = useState<Step>('Direction')
  const [role, setRole] = useState<Role | null>(null)
  const [proposalKey, setProposalKey] = useState<Of<typeof ProposalKey> | null>(null)
  const [accepting, setAccepting] = useState<ProposalStep | null>(null)
  const firstOpen = steps.open[0] ?? steps.steps[steps.steps.length - 1]!
  const active = steps.open.includes(chosen) ? chosen : firstOpen
  const go = (step: Step) => setChosen(step)
  const projectQuestions = questionsFor(project, project.owner)
    .filter(({ owner }) => owner._tag === 'Project')
  const projectActs = active === 'Activation'
    ? [...project.acts.values()].filter(({ move }) => move._tag === 'Start')
    : []
  const tab = (step: Step) => html`<button class="tab" role="tab" aria-selected=${active === step}
    disabled=${!steps.open.includes(step)} onClick=${() => go(step)}>${stepTitle(step)}</button>`
  return html`<section class="onboarding review-shell" aria-label="Onboarding">
    <section class="review-stage" aria-label="Setup">
      ${projectQuestions.length ? html`<div class="onboarding-project-question" aria-label="Project question">
        ${projectQuestions.map(({ question }) => questionCard({
          key: question.changedIn, question, owner: { _tag: 'Project' },
          project, read: project.read,
          submit: async (submission: Submission) => {
            const result = await submit(submission)
            return Result.isFailure(result) ? result.failure : null
          },
        }))}</div>` : null}
      <div class="tabs steps" role="tablist" aria-label="Onboarding steps">
        ${tab('Direction')}${tab('Role')}${tab('Staffing')}${tab('Activation')}
      </div>
      ${active === 'Direction' ? directionStep({ project, settled: steps.settled.includes('Direction'),
        onDirection: openDirection, onAccept: () => setAccepting('Direction'), onNext: () => go('Role') })
        : active === 'Role' ? roleStep({ project, guidance: history.guidance, settled: steps.settled.includes('Role'),
          onRole: setRole, onNewRole: (proposal: Proposal) => setProposalKey(proposal.key),
          onAccept: () => setAccepting('Role'), onNext: () => go('Staffing') })
          : active === 'Staffing' ? staffingStep({ project, submit, onAccept: () => setAccepting('Staffing') })
            : html`<div class="review-stage">
              ${activationPanel({ project, guidance: history.guidance, submit, markerFiles })}
              ${projectActs.map((act) => actCard({ act, project, read: project.read, submit }, act.key))}
            </div>`}
    </section>
    ${role ? roleModal({ role, project, guidance: history.guidance, submit,
      openDirection: (key: Of<typeof ProposalKey>) => { setRole(null); openDirection(key) },
      onClose: () => setRole(null) }, role.key) : null}
    ${proposalKey ? proposalModal({ proposalKey, project, guidance: history.guidance, submit,
      onClose: () => setProposalKey(null) }, proposalKey) : null}
    ${accepting ? acceptanceModal({ step: accepting, project, submit,
      onDone: () => { if (accepting !== 'Staffing')
        go(accepting === 'Direction' ? 'Role' : accepting === 'Role' ? 'Staffing' : 'Activation') },
      onClose: () => setAccepting(null) }, accepting) : null}
  </section>`
}
export const onboardingView = (props: Parameters<typeof OnboardingView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${OnboardingView} ...${props} key=${key} />`
