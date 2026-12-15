// The view-only onboarding shell: a stepper over the host's drafted directions, roles, staff
// and workflow, then the one acceptance (accept and activate). Every revision goes through the
// host; the owner only confirms, and only by accepting and activating in one transaction.
import { html } from 'htm/preact'
import { useState } from 'preact/hooks'

import { questionsFor } from '../../../core/derived/project/next-step.ts'
import { onboardingProposals } from '../../../core/derived/project/onboarding-step.ts'
import {
  hostRole, projectStaffing, responsibilityOf, roleKeyFor, rolesOf, staffOf,
  type ApprovedFiles, type Direction, type Of, type Project, type Proposal, type Role, type Staff,
  type StoredEvent, type Submission, type Summary,
} from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import type { ProposalReply } from './project-api.ts'
import { onboardingActivate } from './onboarding-activate.ts'
import { onboardingDirections } from './onboarding-directions.ts'
import { onboardingRoles } from './onboarding-roles.ts'
import { onboardingStaff } from './onboarding-staff.ts'
import { onboardingWorkflow } from './onboarding-workflow.ts'
import { questionCard } from './project-question.ts'

type StepId = 'direction' | 'roles' | 'staff' | 'workflow' | 'activate'
type Guidance = History['guidance']

const STEPS = [
  {
    id: 'direction', title: 'Directions', hint: 'What good work looks like',
    ask: 'When these directions look right, the host drafts the roles from them.',
    next: 'Draft roles',
  },
  {
    id: 'roles', title: 'Roles', hint: 'Who does what',
    ask: 'If a role looks wrong, tell the host: it reworks the directions and redrafts from there.',
    next: 'Draft staff',
  },
  {
    id: 'staff', title: 'Staff', hint: 'Who serves each role',
    ask: 'If the staff look wrong, tell the host; it redrafts them.',
    next: 'Draft the workflow',
  },
  {
    id: 'workflow', title: 'Workflow', hint: 'How work moves',
    ask: 'If the flow looks wrong, tell the host: it reworks the directions and redrafts from there.',
    next: 'Review everything',
  },
  {
    id: 'activate', title: 'Activate', hint: 'Start the project',
    ask: '', next: '',
  },
] as const satisfies readonly {
  readonly id: StepId
  readonly title: string
  readonly hint: string
  readonly ask: string
  readonly next: string
}[]

// The intro for Directions is rendered inside onboardingDirections; the other steps carry it
// here so the shell owns the step heading and its one-line explanation.
const INTRO: Readonly<Record<Exclude<StepId, 'direction'>, string>> = {
  roles: 'Each role is one kind of work the directions need. Host and Pipeline are in every project.',
  staff: 'Staff are the AI sessions that do the work. Green means ready; yellow means some checks are still open.',
  workflow: 'Each card is a role with the staff member who does it. Arrows are relations: blue sends work out, orange brings it back. Hover or tap to read one.',
  activate: 'One last look. Accepting here accepts everything you have seen, and starts the work.',
}

const byChanged = (left: Proposal, right: Proposal): number =>
  Number(left.changedIn) - Number(right.changedIn)

// Every live host-drafted direction for this project, oldest change first.
const draftedDirections = (project: Project): readonly Direction[] => {
  const directions: Direction[] = []
  const proposals = onboardingProposals(project, 'Direction')
    .filter((proposal) => proposal.phase._tag !== 'Removed')
    .sort(byChanged)
  for (const proposal of proposals) {
    const value = proposal.subject.value
    if (value._tag === 'Direction') directions.push(value)
  }
  return directions
}

// The roles in force for the owner: accepted project roles read through the shared guidance
// snapshot, then the latest live onboarding Role proposals on top. An entry without an
// owner-facing summary is not shown.
const effectiveRoles = (project: Project, guidance: Guidance) => {
  type RoleEntry = {
    readonly role: Role
    readonly summary: Summary
    readonly fixed: boolean
  }
  type PendingRoleEntry = {
    readonly role: Role
    readonly summary: Summary | undefined
    readonly fixed: boolean
  }
  const byKey = new Map<string, PendingRoleEntry>()
  const hostKey = project.roles.host.key
  const pipelineKey = project.roles.pipeline.key
  for (const role of rolesOf(project)) {
    byKey.set(String(role.key), {
      role,
      summary: responsibilityOf(project, role.key, guidance)?.value.summary,
      fixed: role.key === hostKey || role.key === pipelineKey,
    })
  }
  const proposals = onboardingProposals(project, 'Role')
    .filter((proposal) => proposal.phase._tag !== 'Removed')
    .sort(byChanged)
  for (const proposal of proposals) {
    const value = proposal.subject.value
    if (value._tag !== 'Role') continue
    switch (value.change._tag) {
      case 'Added': {
        if (!value.change.summary) break
        const key = roleKeyFor(proposal.key)
        const current = byKey.get(String(key))
        byKey.set(String(key), {
          role: current === undefined
            ? { key, name: value.change.name, icon: value.change.icon }
            : { ...current.role, name: value.change.name, icon: value.change.icon },
          summary: value.change.summary,
          fixed: current?.fixed ?? false,
        })
        break
      }
      case 'Edited': {
        const current = byKey.get(String(value.change.role))
        if (current === undefined || !value.change.summary) break
        byKey.set(String(value.change.role), {
          role: { ...current.role, icon: value.change.icon },
          summary: value.change.summary,
          fixed: current.fixed,
        })
        break
      }
      case 'Removed': {
        byKey.delete(String(value.change.role))
        break
      }
      default: {
        const exhaustive: never = value.change
        return exhaustive
      }
    }
  }
  const entries: RoleEntry[] = []
  for (const { role, summary, fixed } of byKey.values()) {
    if (summary === undefined) continue
    entries.push({ role, summary, fixed })
  }
  return entries
}

// The role records a direction sequence resolves its stage roles against.
const directionRoles = (project: Project, entries: ReturnType<typeof effectiveRoles>): readonly Role[] => {
  const byKey = new Map<string, Role>()
  for (const { role } of entries) byKey.set(String(role.key), role)
  for (const role of rolesOf(project)) {
    if (!byKey.has(String(role.key))) byKey.set(String(role.key), role)
  }
  return [...byKey.values()]
}

// The staffing plan the owner is looking at: a waiting onboarding Staffing proposal (else the
// latest live one), falling back to the opening or accepted plan from shared guidance.
const draftedStaffing = (project: Project): ReturnType<typeof projectStaffing> => {
  const proposals = onboardingProposals(project, 'Staffing')
    .filter((proposal) => proposal.phase._tag !== 'Removed' && proposal.subject.value._tag === 'Staffing')
    .sort((left, right) => Number(right.changedIn) - Number(left.changedIn))
  const chosen = proposals.find((proposal) => proposal.phase._tag === 'WaitingForOwner') ?? proposals[0]
  if (chosen === undefined) return undefined
  const value = chosen.subject.value
  return value._tag === 'Staffing' ? value : undefined
}

const effectiveStaff = (project: Project, guidance: Guidance): readonly Staff[] => {
  const plan = draftedStaffing(project) ?? projectStaffing(project, guidance)
  if (plan === undefined) return []
  const byKey = new Map<string, Staff>()
  for (const member of plan.staff.values()) byKey.set(String(member.key), member)
  const unique = [...byKey.values()]
  const hostKey = hostRole(project).key
  const acceptedHostKey = staffOf(project, hostKey, guidance)?.key
  const host = unique.find((member) => member.roles.includes(hostKey))
    ?? unique.find((member) => member.key === acceptedHostKey)
  if (host === undefined) return unique
  return [host, ...unique.filter((member) => member.key !== host.key)]
}

const directionsView = (props: Parameters<typeof onboardingDirections>[0]): ReturnType<typeof html> =>
  html`<${onboardingDirections} ...${props} />`
const rolesView = (props: Parameters<typeof onboardingRoles>[0]): ReturnType<typeof html> =>
  html`<${onboardingRoles} ...${props} />`
const staffView = (props: Parameters<typeof onboardingStaff>[0]): ReturnType<typeof html> =>
  html`<${onboardingStaff} ...${props} />`
const workflowView = (props: Parameters<typeof onboardingWorkflow>[0]): ReturnType<typeof html> =>
  html`<${onboardingWorkflow} ...${props} />`
const activateView = (props: Parameters<typeof onboardingActivate>[0]): ReturnType<typeof html> =>
  html`<${onboardingActivate} ...${props} />`

function OnboardingView({ project, history, events, submit, markerFiles }: {
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly submit: (submission: Submission) => Promise<ProposalReply>
  readonly markerFiles: () => Promise<Of<typeof ApprovedFiles>>
}): ReturnType<typeof html> {
  const [stepId, setStepId] = useState<StepId>('direction')
  const [seen, setSeen] = useState<ReadonlySet<StepId>>(() => new Set())

  const directions = draftedDirections(project)
  const roleEntries = effectiveRoles(project, history.guidance)
  const staff = effectiveStaff(project, history.guidance)
  const roles = directionRoles(project, roleEntries)

  const step = STEPS.find((candidate) => candidate.id === stepId) ?? STEPS[0]
  const stepIndex = STEPS.indexOf(step)
  const isSeen = seen.has(step.id)
  const nextStep = STEPS[stepIndex + 1]
  const opened = (index: number): boolean =>
    STEPS.slice(0, index).every((candidate) => seen.has(candidate.id))

  const onboardingKeys = new Set<string>()
  for (const proposal of project.proposals.values()) {
    if (proposal.subject._tag === 'Onboarding' && proposal.phase._tag !== 'Removed')
      onboardingKeys.add(String(proposal.key))
  }
  const questions = questionsFor(project, project.owner).filter(({ owner }) =>
    owner._tag === 'Project' ||
    (owner._tag === 'Proposal' && onboardingKeys.has(String(owner.key))))

  const advance = (markSeen: boolean): void => {
    if (nextStep === undefined) return
    if (markSeen) {
      setSeen((previous) => {
        const updated = new Set(previous)
        updated.add(step.id)
        return updated
      })
    }
    setStepId(nextStep.id)
  }

  const body = step.id === 'direction'
    ? directionsView({ directions, roles })
    : step.id === 'roles'
      ? rolesView({ roles: roleEntries })
      : step.id === 'staff'
        ? staffView({ project, events, staff })
        : step.id === 'workflow'
          ? workflowView({ project, directions, roles: roleEntries, staff })
          : activateView({ project, directions, roles: roleEntries, staff, submit, markerFiles })

  return html`<section class="onboarding onboarding-next" aria-label="Onboarding">
    ${questions.length === 0 ? null : html`<section class="onboarding-questions review-questions" aria-label="Questions">
      ${questions.map(({ question, owner }) => questionCard({
        key: question.changedIn, question, owner, project,
      }))}
    </section>`}
    <ol class="stepper">
      ${STEPS.map((candidate, index) => {
        const done = seen.has(candidate.id)
        const isCurrent = candidate.id === step.id
        return html`<li key=${candidate.id} class=${done ? 'done' : undefined}>
          <button type="button" data-step=${candidate.id}
            disabled=${!opened(index)}
            aria-current=${isCurrent ? 'step' : undefined}
            onClick=${() => { if (opened(index)) setStepId(candidate.id) }}>
            <span class="n">${done ? '✓' : index + 1}</span>
            <span><b>${candidate.title}</b><small>${candidate.hint}</small></span>
          </button>
        </li>`
      })}
    </ol>
    <div class="panel">
      <div class="stephead">
        <div>
          <h2>${`${stepIndex + 1}. ${step.title}`}</h2>
          ${step.id === 'direction' ? null : html`<p>${INTRO[step.id]}</p>`}
        </div>
        <div class="st">
          ${step.id === 'activate' ? null : html`<span class=${isSeen ? 'badge good' : 'badge'}>${isSeen ? 'Seen' : 'Draft'}</span>`}
        </div>
      </div>
      ${body}
      ${step.id === 'activate' ? null : html`<div class="actions">
        <p>${isSeen ? 'Drafted. Nothing is accepted until you activate.' : step.ask}</p>
        <button class="btn primary" type="button"
          onClick=${() => advance(!isSeen)}>${isSeen && nextStep !== undefined ? `Go to ${nextStep.title.toLowerCase()}` : step.next}</button>
      </div>`}
    </div>
  </section>`
}

export const onboardingView = (props: Parameters<typeof OnboardingView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${OnboardingView} ...${props} key=${key} />`
