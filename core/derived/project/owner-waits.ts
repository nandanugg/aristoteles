// What waits for the owner: one list derived from the engine's own due steps and phases. No
// stored list; a journal change changes the list. The rows keep the engine's order: oldest
// change first, exactly as the single next step's own due list.
import { raisedReason,
  approvedProposals, Rationale,
  type Assessment, type EventNumber, type Human, type LiveSession, type Of, type Project,
  type RaiseReason, type Task,
} from '../../schema/project.ts'
import { availableSteps, type AvailableStep } from './next-step.ts'

export type StepKind = 'system' | 'guidance' | 'relay' | 'question' | 'proposal' | 'activation' | 'end'

const raisedReasonWord = (reason: Of<typeof RaiseReason>): string => {
  switch (reason) {
    case 'Tries': return 'the tries ran out'
    case 'Misses': return 'the result missed the rule again'
    case 'NoRule': return 'no rule says what is wrong'
    case 'TooBig': return 'the task is too big'
    case 'WrongTask': return 'the task is the wrong task'
    case 'Interference': return 'something interfered with the work'
    case 'ContractWrong': return 'the result broke a promised contract'
    case 'RejectedByHuman': return 'the owner rejected the result'
  }
}

const missedWord = (missed: Assessment['missed']): string => {
  switch (missed) {
    case 'Staff': return 'the staff missed it'
    case 'Guidance': return 'the guidance missed it'
    case 'MovingTarget': return 'the app moved under the guidance'
  }
}

// The reason a raised task asks for the owner: what happened, and the pipeline's assessment
// when it has one. The same words serve the page and the CLI.
export const taskProblemWords = (task: Task): readonly Of<typeof Rationale>[] => {
  const { phase } = task
  if (phase._tag !== 'Raised') return []
  return [
    Rationale.make(raisedReasonWord(raisedReason(phase))),
    ...(phase.fix._tag === 'Assessed'
      ? [Rationale.make(`assessed · ${missedWord(phase.fix.assessment.missed)} · ${phase.fix.assessment.why}`)] : []),
  ]
}

// A raised task is a guidance problem when the fault is in a rule, a contract, a task brief or
// the app the guidance describes; a staff failure, an interference or a result the owner
// rejected is a system problem. The pipeline's own assessment decides when it has one.
const taskKind = (task: Task, duty: AvailableStep['for']): StepKind => {
  if (task.phase._tag === 'Raised') {
    if (task.phase.fix._tag === 'Assessed')
      return task.phase.fix.assessment.missed === 'Staff' ? 'system' : 'guidance'
    switch (raisedReason(task.phase)) {
      case 'NoRule': case 'Misses': case 'ContractWrong': case 'TooBig': case 'WrongTask': return 'guidance'
      case 'Tries': case 'Interference': case 'RejectedByHuman': return 'system'
    }
  }
  switch (duty) {
    case 'Assess':
    case 'DraftFix':
    case 'TryAgain': return 'guidance'
    default: return 'system'
  }
}

const kindOf = (step: AvailableStep): StepKind => {
  switch (step.subject._tag) {
    case 'Act': return step.subject.act.target._tag === 'End' ? 'end' : 'relay'
    case 'Question': return 'question'
    case 'Proposal': return 'proposal'
    case 'Task': return taskKind(step.subject.task, step.for)
  }
}

const changedInOf = ({ subject }: AvailableStep): Of<typeof EventNumber> =>
  subject._tag === 'Task' ? subject.task.changedIn
    : subject._tag === 'Question' ? subject.question.changedIn
      : subject._tag === 'Act' ? subject.act.changedIn
        : subject.proposal.changedIn

export type OwnerWait = Readonly<{
  readonly kind: StepKind
  readonly subject: AvailableStep['subject'] | { readonly _tag: 'Project' }
  readonly for: AvailableStep['for']
  readonly changedIn: Of<typeof EventNumber>
}>

// Activation becomes due when the last gating proposal was accepted, not when the project line
// last changed: the row keeps the engine's oldest-first order against an older question or act.
const activationDueIn = (
  proposals: NonNullable<ReturnType<typeof approvedProposals>>,
): Of<typeof EventNumber> =>
  proposals.reduce((latest, { acceptedIn }) => acceptedIn > latest ? acceptedIn : latest, proposals[0]!.acceptedIn)

export const ownerWaits = (
  project: Project, authority: LiveSession | Of<typeof Human>,
): readonly OwnerWait[] => {
  // Activation is the one project move the due-step list does not carry: it is owed only after
  // every proposal is accepted, and it is read from the phase itself.
  const approved = project.phase._tag === 'Onboarding' ? approvedProposals(project) : null
  const activation: readonly OwnerWait[] = approved
    ? [{ kind: 'activation', subject: { _tag: 'Project' }, for: 'Choose', changedIn: activationDueIn(approved) }] : []
  const steps = availableSteps(project, authority).map((step) => ({
    kind: kindOf(step), subject: step.subject, for: step.for, changedIn: changedInOf(step),
  }))
  return [...activation, ...steps].sort((left, right) => left.changedIn - right.changedIn)
}
