// What waits, and why. Both lists are derived from the engine's own steps and conditions: the
// owner's list is the due steps nextStep heads, and a task's reason is the admission, capacity,
// session and queue facts that hold it. Nothing here is stored.
import {
  approvedProposals, latestSession, staffOf, subagentCapacity, taskAdmission, taskReviewStaff, taskRole,
  unsettledAttempt, type AttemptNumber, type EventNumber, type Human, type LiveSession, type Of,
  type Project, type StoredEvent, type Task,
} from '../../schema/project.ts'
import { hostReviewQueue } from '../../state/host-review.ts'
import { availableSteps, type AvailableStep } from './next-step.ts'

// The word the page badges a due step with; each names where the step comes from.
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

// An owner's wait carries the derived records themselves, so a card reads the domain value.
export type OwnerWait = Readonly<{
  readonly kind: StepKind
  readonly subject: AvailableStep['subject'] | { readonly _tag: 'Project' }
  readonly for: AvailableStep['for']
}>

// The activation step is not a line submission: the owner approves the files the host prepared.
// It is derived from the phase and the accepted onboarding proposals, never stored.
export const ownerWaits = (
  project: Project, authority: LiveSession | Of<typeof Human>, _events?: readonly StoredEvent[],
): readonly OwnerWait[] => {
  const activation: readonly OwnerWait[] = project.phase._tag === 'Onboarding' && approvedProposals(project)
    ? [{ kind: 'activation', subject: { _tag: 'Project' }, for: 'Choose' }] : []
  return [...activation, ...availableSteps(project, authority).map((step) => ({
    kind: kindOf(step), subject: step.subject, for: step.for,
  }))]
}

// The condition that holds a task: the first one the engine would meet, in its own order.
export type WaitReason =
  | { readonly _tag: 'Ready' }
  | { readonly _tag: 'Replaced' }
  | { readonly _tag: 'Predecessor' }
  | { readonly _tag: 'Contract' }
  | { readonly _tag: 'Capacity' }
  | { readonly _tag: 'Paused' }
  | { readonly _tag: 'Unsettled'; readonly attempt: Of<typeof AttemptNumber> }
  | { readonly _tag: 'ReviewQueue'; readonly position: Of<typeof EventNumber> }

const queuePosition = (project: Project, task: Task): Of<typeof EventNumber> | undefined => {
  if (task.phase._tag !== 'Reviewing' || task.phase.assignment._tag !== 'Waiting') return undefined
  const entry = hostReviewQueue(project).find((queued) => queued._tag === 'Task' && queued.task.key === task.key)
  return entry?._tag === 'Task' && task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting'
    ? task.phase.assignment.queuedIn : undefined
}

export const waitReason = (project: Project, task: Task): WaitReason => {
  const admission = taskAdmission(project, task)
  if (admission === 'Replaced') return { _tag: 'Replaced' }
  if (admission === 'Predecessor') return { _tag: 'Predecessor' }
  if (admission === 'Contract') return { _tag: 'Contract' }
  const position = queuePosition(project, task)
  if (position !== undefined) return { _tag: 'ReviewQueue', position }
  const staff = task.phase._tag === 'Reviewing' ? taskReviewStaff(project, task) : staffOf(project, taskRole(task))
  if (staff && task.phase._tag !== 'Working' && subagentCapacity(project, staff).freeSubagents === 0)
    return { _tag: 'Capacity' }
  const session = staff && latestSession(project, staff)
  if (session?._tag === 'Paused') return { _tag: 'Paused' }
  const attempt = unsettledAttempt(task)
  if (attempt !== undefined) return { _tag: 'Unsettled', attempt }
  return { _tag: 'Ready' }
}
