// What waits for the owner: one list derived from the engine's own due steps and phases. No
// stored list; a journal change changes the list.
import { approvedProposals, type Human, type LiveSession, type Of, type Project } from '../../schema/project.ts'
import { availableSteps, type AvailableStep } from './next-step.ts'

export type StepKind = 'system' | 'guidance' | 'relay' | 'question' | 'proposal' | 'activation' | 'end'

const kindOf = (step: AvailableStep): StepKind => {
  switch (step.subject._tag) {
    case 'Act': return step.subject.act.target._tag === 'End' ? 'end' : 'relay'
    case 'Question': return 'question'
    case 'Proposal': return 'proposal'
    case 'Task':
      switch (step.for) {
        case 'Assess':
        case 'DraftFix':
        case 'TryAgain': return 'guidance'
        default: return 'system'
      }
  }
}

export type OwnerWait = Readonly<{
  readonly kind: StepKind
  readonly subject: AvailableStep['subject'] | { readonly _tag: 'Project' }
  readonly for: AvailableStep['for']
}>

export const ownerWaits = (
  project: Project, authority: LiveSession | Of<typeof Human>, _events?: readonly import('../../schema/project.ts').StoredEvent[],
): readonly OwnerWait[] => {
  const activation: readonly OwnerWait[] = project.phase._tag === 'Onboarding' && approvedProposals(project)
    ? [{ kind: 'activation', subject: { _tag: 'Project' }, for: 'Choose' }] : []
  return [...activation, ...availableSteps(project, authority).map((step) => ({
    kind: kindOf(step), subject: step.subject, for: step.for,
  }))]
}
