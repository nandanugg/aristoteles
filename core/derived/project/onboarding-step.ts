import { staffingVersion, type Proposal, type Project, type ProposalValue } from '../../schema/project.ts'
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
    case 'Responsibility': return 'Role'
    case 'Staffing': return 'Staffing'
    default: return undefined
  }
}

const openQuestion = (proposal: Proposal) =>
  [...proposal.questions.values()].some((question) => question.state._tag === 'Open')

// Every proposal a step holds: its cards and its Accept all read this one list.
export const onboardingProposals = (project: Project, step: ProposalStep): readonly Proposal[] =>
  [...project.proposals.values()].filter((proposal) => stepOf(proposal) === step)

// A step is settled when every proposal it holds is accepted or removed and no question on
// one is still open. Directions must exist before the next step opens: an empty draft is not
// a settled one, and the owner cannot continue past it. The roles arrive with the project, so
// an untouched Roles step is settled without proposals. The last step is the activation the
// project line itself owns; it opens once the three proposal steps are settled.
export const onboardingSteps = (project: Project): Readonly<{
  readonly steps: readonly Step[]
  readonly settled: readonly Step[]
  readonly open: readonly Step[]
}> => {
  const isSettled = (step: ProposalStep): boolean => {
    const held = onboardingProposals(project, step)
    if (step === 'Direction' && held.length === 0) return false
    // Activation needs an accepted staffing version, not only the opening plan.
    if (step === 'Staffing' && staffingVersion(project) === undefined) return false
    return held.every((proposal) =>
      (proposal.phase._tag === 'Accepted' || proposal.phase._tag === 'Removed') && !openQuestion(proposal))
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
