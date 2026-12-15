import { type Proposal, type Project, type ProposalValue } from '../../schema/project.ts'
import type { WaitKind } from './wait-kind.ts'

type Step = Extract<ProposalValue, { _tag: 'Direction' | 'Role' | 'Staffing' }>['_tag'] | Extract<WaitKind, 'Activation'>
type ProposalStep = Extract<Step, 'Direction' | 'Role' | 'Staffing'>

// The onboarding steps in the order the page shows them. A proposal's value names its step;
// a Responsibility is a Role edit, as the old Roles step held both. Only a proposal about the
// project's onboarding is a step card; a Fix or Contract is task work on the board.
const stepOf = (proposal: Proposal): ProposalStep | undefined => {
  if (proposal.subject._tag !== 'Onboarding') return undefined
  switch (proposal.subject.value._tag) {
    case 'Direction': return 'Direction'
    case 'Role':
    case 'Removed':
    case 'Responsibility': return 'Role'
    case 'Staffing': return 'Staffing'
    default: return undefined
  }
}

// Every proposal a step holds: its cards and its Accept all read this one list.
export const onboardingProposals = (project: Project, step: ProposalStep): readonly Proposal[] =>
  [...project.proposals.values()].filter((proposal) => stepOf(proposal) === step)

// A step is settled when its drafts have been submitted or accepted and no question on one is
// still open. Directions and staffing need at least one live draft; untouched opening roles
// already cover the Roles step.
export const onboardingSteps = (project: Project): Readonly<{
  readonly steps: readonly Step[]
  readonly settled: readonly Step[]
  readonly open: readonly Step[]
}> => {
  const live = (step: ProposalStep) => onboardingProposals(project, step)
    .filter(({ phase }) => phase._tag !== 'Removed')
  const isSettled = (step: ProposalStep): boolean => {
    const held = onboardingProposals(project, step)
    const active = live(step)
    if (step === 'Direction' && active.length === 0) return false
    if (active.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')) return false
    if (held.some((proposal) => [...proposal.questions.values()].some((question) => question.state._tag === 'Open')))
      return false
    return true
  }
  const steps: Step[] = []
  const settled: Step[] = []
  const open: Step[] = []
  let earlier = true
  for (const step of ['Direction', 'Role', 'Staffing'] as const) {
    const done = isSettled(step)
    steps.push(step)
    if (done) settled.push(step)
    if (earlier) open.push(step)
    earlier = earlier && done
  }
  steps.push('Activation')
  if (project.phase._tag !== 'Onboarding') settled.push('Activation')
  if (earlier) open.push('Activation')
  return { steps, settled, open }
}
