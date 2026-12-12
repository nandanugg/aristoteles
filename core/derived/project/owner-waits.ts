// What waits for the owner: one list derived from the engine's own due steps and phases. No
// stored list; a journal change changes the list. The rows keep the engine's order: oldest
// change first, exactly as the single next step's own due list.
import { raisedReason,
  Rationale, unsettledAttempt,
  type Assessment, type EventNumber, type LiveSession, type Of, type Owner, type Project,
  type RaiseReason, type StoredEvent, type Task, type Timestamp,
} from '../../schema/project.ts'
import { availableSteps, type AvailableStep } from './next-step.ts'
import type { History } from '../../state/history.ts'

const raisedReasonWord = (reason: Of<typeof RaiseReason>): string => {
  switch (reason) {
    case 'Tries': return 'the tries ran out'
    case 'Misses': return 'the result missed the rule again'
    case 'NoRule': return 'no rule says what is wrong'
    case 'TooBig': return 'the task is too big'
    case 'WrongTask': return 'the task is the wrong task'
    case 'Interference': return 'something interfered with the work'
    case 'ContractWrong': return 'the result broke a promised contract'
    case 'Budget': return 'the run spent its budget'
  }
}

const missedWord = (missed: Assessment['missed']): string => {
  switch (missed) {
    case 'Staff': return 'the staff missed it'
    case 'Guidance': return 'the guidance missed it'
    case 'MovingArtifact': return 'the artifact moved under the work'
  }
}

// The reason a raised task asks for the owner: what happened, and the pipeline's assessment
// when it has one. A dropped task whose attempt was never observed still asks its sender for
// the finding that settles it; that reason is the same one the task brief prints.
export const taskProblemWords = (task: Task): readonly Of<typeof Rationale>[] => {
  const { phase } = task
  if (phase._tag === 'Dropped') {
    const attempt = unsettledAttempt(task)
    return attempt === undefined ? [] : [Rationale.make(
      `Attempt ${attempt} has no reported result; its sender reports what it found to settle the drop.`)]
  }
  if (phase._tag !== 'Raised') return []
  return [
    Rationale.make(raisedReasonWord(raisedReason(phase))),
    ...(phase.fix._tag === 'Assessed'
      ? [Rationale.make(`assessed · ${missedWord(phase.fix.assessment.missed)} · ${phase.fix.assessment.why}`)] : []),
  ]
}

const changedInOf = ({ subject }: AvailableStep): Of<typeof EventNumber> =>
  subject._tag === 'Task' ? subject.task.changedIn
    : subject._tag === 'Question' ? subject.question.changedIn
      : subject._tag === 'Act' ? subject.act.changedIn
        : subject.proposal.changedIn

export type OwnerWait = Readonly<{
  readonly subject: AvailableStep['subject'] | { readonly _tag: 'Project' }
  readonly for: AvailableStep['for']
  readonly changedIn: Of<typeof EventNumber>
}>

// Activation becomes due when the last gating proposal was accepted, not when the project line
// last changed: the row keeps the engine's oldest-first order against an older question or act.
// Activation is owed when every onboarding proposal is terminal and the project picked both
// a direction and a staffing arrangement. Its due instant is the latest of those picks.
const activationDueIn = (project: Project): Of<typeof EventNumber> | undefined => {
  if (project.phase._tag !== 'Onboarding') return undefined
  if ([...project.proposals.values()].some(({ phase }) => phase._tag !== 'Accepted' && phase._tag !== 'Removed'))
    return undefined
  const needed = project.picks.filter((pick) => pick.kind === 'Direction' || pick.kind === 'Staffing')
  if (!needed.some((pick) => pick.kind === 'Direction') || !needed.some((pick) => pick.kind === 'Staffing'))
    return undefined
  return needed.reduce((latest, pick) => pick.acceptedIn > latest ? pick.acceptedIn : latest, needed[0]!.acceptedIn)
}

export const ownerWaits = (
  project: Project, authority: LiveSession | Of<typeof Owner>,
  events: readonly StoredEvent[] = [], now?: Of<typeof Timestamp>, history?: History,
): readonly OwnerWait[] => {
  // Activation is the one project move the due-step list does not carry; it is read from the
  // phase and the project's own picks.
  const dueIn = activationDueIn(project)
  const activation: readonly OwnerWait[] = dueIn === undefined
    ? [] : [{ subject: { _tag: 'Project' }, for: 'Choose', changedIn: dueIn }]
  const steps = availableSteps(project, authority, events, now, history).map((step) => ({
    subject: step.subject, for: step.for, changedIn: changedInOf(step),
  }))
  return [...activation, ...steps].sort((left, right) => left.changedIn - right.changedIn)
}
