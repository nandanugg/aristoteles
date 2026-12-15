// What waits for the owner: one list derived from the engine's own due steps and phases. No
// stored list; a journal change changes the list. The rows keep the engine's order: oldest
// change first, exactly as the single next step's own due list.
import { raisedReason,
  Rationale, unsettledAttempt,
  type Assessment, type EventNumber, type LiveSession, type Of, type Owner, type Project,
  type StoredEvent, type Task, type Timestamp,
} from '../../schema/project.ts'
import { availableSteps, type AvailableStep } from './next-step.ts'
import type { History } from '../../state/history.ts'

const raisedReasonWord = (reason: ReturnType<typeof raisedReason>): string => {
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

// The onboarding acceptance becomes due when every onboarding draft has been submitted and
// waits for the owner; no draft is still with its proposer and no question is open. Its due
// instant is the latest of those drafts.
const activationDueIn = (project: Project): Of<typeof EventNumber> | undefined => {
  if (project.phase._tag !== 'Onboarding') return undefined
  const drafts = [...project.proposals.values()].filter(({ subject }) => subject._tag === 'Onboarding')
  if (drafts.length === 0) return undefined
  if (drafts.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing')) return undefined
  if (drafts.some(({ questions }) => [...questions.values()].some((question) => question.state._tag === 'Open')))
    return undefined
  const live = drafts.filter(({ phase }) => phase._tag !== 'Removed')
  if (!live.some(({ subject }) => subject.value._tag === 'Direction')) return undefined
  return drafts.reduce((latest, proposal) => proposal.changedIn > latest ? proposal.changedIn : latest,
    drafts[0]!.changedIn)
}

export const ownerWaits = (
  project: Project, authority: LiveSession | Of<typeof Owner>,
  events: readonly StoredEvent[] = [], now?: Of<typeof Timestamp>, history?: History,
): readonly OwnerWait[] => {
  // Activation is the one project move the due-step list does not carry; it is read from the
  // phase and the folder's guided drafts.
  const dueIn = activationDueIn(project)
  const activation: readonly OwnerWait[] = dueIn === undefined
    ? [] : [{ subject: { _tag: 'Project' }, for: 'Choose', changedIn: dueIn }]
  const steps = availableSteps(project, authority, events, now, history).map((step) => ({
    subject: step.subject, for: step.for, changedIn: changedInOf(step),
  }))
  return [...activation, ...steps].sort((left, right) => left.changedIn - right.changedIn)
}
