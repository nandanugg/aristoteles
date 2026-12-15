// The FV gap's engine drive: a derivation witness state is not only decoded from the model's
// case facts, it is also made to take the moves its own due-step list shows. A shown task move
// is applied through the real `applyTaskMove` and must be accepted; the changed task is folded
// back into the project and the four answers are re-derived at the resulting state. The M2
// fix step (a leaf's ContractWrong guidance fix) is a proposal-line move, so it is opened and
// submitted through the real `applyProposalMove` instead.
import { Result, Schema } from 'effect'
import {
  copyProjectGuidance,
  EventNumber, ProposalEvent, ProposalKey, ReadPosition, TaskEvent, TaskKey,
  Rationale, liveSession, parentOf, pendingFix, pipelineStaff, refuse, senderOf, staffOf, staffedIn,
  takeAsIsEligibility, taskReviewStaff, taskRole, raisedReason,
  type LiveSession, type Of, type Project, type Refusal, type Task,
} from '../../../schema/project.ts'
import { fixKind } from '../../../state/raised.ts'
import { noHistory } from '../../../state/history.ts'
import { applyTaskMove } from '../../../state/task.ts'
import { applyProposalMove } from '../../../state/proposal.ts'
import { availableSteps, type AvailableStep } from '../next-step.ts'

export type DriveOutcome = Readonly<{
  readonly step: AvailableStep
  readonly result: Result.Result<Task | Project, Refusal>
}>

const eventNumber = (project: Project) => EventNumber.make(Number(project.read) + 1)
const at = '1970-01-01T00:00:00.000Z'
const liveFor = (project: Project, staffKey: string | undefined): LiveSession | undefined =>
  staffKey === undefined ? undefined : [...project.sessions.values()].find((session): session is LiveSession =>
    session._tag === 'Live' && session.staff === staffKey)

// Every authority the shown-step list can be asked for: the owner and the live session of
// each staff role this task could owe. A missing session simply contributes no step.
const authorities = (project: Project, task: Task) => {
  const sender = senderOf(project, task)
  const staffKeys = [
    staffOf(project, taskRole(task))?.key,
    taskReviewStaff(project, task)?.key,
    sender?._tag === 'Staff' ? sender.key : undefined,
    pipelineStaff(project)?.key,
  ]
  const seen = new Set<string>()
  return [project.owner, ...staffKeys.flatMap((key) => {
    const session = liveFor(project, key)
    if (!session || seen.has(session.key)) return []
    seen.add(session.key)
    return [session]
  })]
}

// The steps a task's own subject shows. A step for another subject (a question, a proposal,
// an act) is that subject's move, not this task's answer.
export const shownSteps = (project: Project, task: Task): readonly AvailableStep[] => {
  const steps = new Map<string, AvailableStep>()
  for (const authority of authorities(project, task))
    for (const step of availableSteps(project, authority))
      if (step.subject._tag === 'Task' && step.subject.task.key === task.key &&
          !steps.has(step.for)) steps.set(step.for, step)
  return [...steps.values()]
}

const actorFor = (project: Project, task: Task): Of<typeof TaskEvent>['actor'] => {
  const sender = senderOf(project, task)
  if (sender?._tag === 'Human') return { _tag: 'Human' }
  const session = liveFor(project, sender?.key)
  if (!session) throw new Error('No live sender session for ' + task.key)
  return { _tag: 'Session', key: session.key }
}

const assigneeActor = (project: Project, task: Task): Of<typeof TaskEvent>['actor'] => {
  const session = liveFor(project, staffOf(project, taskRole(task))?.key)
  if (!session) throw new Error('No live assignee session for ' + task.key)
  return { _tag: 'Session', key: session.key }
}

const reviewActor = (project: Project, task: Task): Of<typeof TaskEvent>['actor'] => {
  const session = liveFor(project, taskReviewStaff(project, task)?.key)
  if (!session) throw new Error('No live review session for ' + task.key)
  return { _tag: 'Session', key: session.key }
}

const pipelineActor = (project: Project, task: Task): Of<typeof TaskEvent>['actor'] => {
  const session = liveFor(project, pipelineStaff(project)?.key)
  if (!session) throw new Error('No live pipeline session for ' + task.key)
  return { _tag: 'Session', key: session.key }
}

const taskEvent = (
  project: Project, task: Task, actor: Of<typeof TaskEvent>['actor'], from: string, move: string, input: unknown,
) => Schema.decodeUnknownSync(TaskEvent)({
  number: eventNumber(project), actor, read: project.read, at,
  line: 'Task', key: task.key, from, move, input,
}) as Exclude<Of<typeof TaskEvent>, { from: null }>

// A leaf's broken promise is fixed by its parent role's replacement contract, not by a
// leaf Fix proposal. The Contract step is that fix when the leaf is raised ContractWrong
// with an assessed Guidance miss.
const leafContractWrong = (task: Task): boolean => {
  const { phase } = task
  return task.work._tag === 'Leaf' && phase._tag === 'Raised' &&
    raisedReason(phase) === 'ContractWrong' && phase.fix._tag === 'Assessed' &&
    phase.fix.assessment.missed === 'Guidance'
}

const finding = { _tag: 'Finished', evidence: [{
  source: { _tag: 'None' }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' },
}] } as const

const part = (task: Task, key: string) => ({
  task: TaskKey.make(key), name: task.name, summary: task.summary, brief: task.brief, stage: task.stage,
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const },
  order: { _tag: 'Independent' as const }, why: 'One attempt.',
})

// One shown step, through the real engine move. The found flag is the model's own observe
// answer, so a code path that asks for a finding the model says is settled refuses the move.
export const drive = (
  project: Project, task: Task, step: AvailableStep, observed: boolean,
): DriveOutcome => {
  const { phase } = task
  const apply = (event: Exclude<Of<typeof TaskEvent>, { from: null }>) =>
    applyTaskMove(project, task, event, noHistory)
  switch (step.for) {
    case 'Report':
      return { step, result: phase._tag === 'Sent'
        ? apply(taskEvent(project, task, assigneeActor(project, task), 'Sent', 'next', {
          staffedIn: staffedIn(project), where: 'Session',
        }))
        : apply(taskEvent(project, task, phase._tag === 'Working' ? phase.attempt.actor : assigneeActor(project, task),
          'Working', 'next', {
            attempt: phase._tag === 'Working' ? phase.attempt.number : 1,
            answer: 'Result', files: [], found: observed ? finding : { _tag: 'None' },
          })) }
    case 'Assign':
      return { step, result: apply(taskEvent(project, task, reviewActor(project, task), 'Reviewing', 'assign', {
        staffedIn: staffedIn(project),
      })) }
    case 'Assess':
      return { step, result: apply(taskEvent(project, task, pipelineActor(project, task), 'Raised', 'assess', {
        missed: 'Guidance', why: 'The guidance was incomplete.',
      })) }
    case 'Choose':
      // Choose is the owner's menu, not one move: take the result as is when eligible,
      // otherwise the same card offers a return or a drop.
      if (phase._tag !== 'Raised')
        return { step, result: Result.fail(refuse('WrongMove', Rationale.make('No raised choice.'))) }
      if (takeAsIsEligibility(phase) === 'Allowed')
        return { step, result: apply(taskEvent(project, task, { _tag: 'Human' }, 'Raised', 'takeAsIs', {
          why: 'Take the finished result.',
        })) }
      if (raisedReason(phase) === 'TooBig' || raisedReason(phase) === 'WrongTask')
        return { step, result: apply(taskEvent(project, task, { _tag: 'Human' }, 'Raised', 'back', {
          summary: { lead: 'Rewrite the brief for one attempt.', points: ['Keep the work to one attempt.'] },
          brief: task.brief, why: 'Rewrite the brief.',
        })) }
      return { step, result: apply(taskEvent(project, task, { _tag: 'Human' }, 'Raised', 'drop', {
        why: 'Drop the raised work.', found: finding,
      })) }
    case 'Stop':
      if (phase._tag === 'Dropped')
        return { step, result: apply(taskEvent(project, task, actorFor(project, task), 'Dropped', 'drop', {
          why: phase.why, found: finding,
        })) }
      if (phase._tag === 'Requested') {
        if (phase.work._tag !== 'Review')
          return { step, result: apply(taskEvent(project, task,
            liveSession(project, phase.work.session) ? { _tag: 'Session', key: phase.work.session } : { _tag: 'Human' },
            'Requested', 'stopped', { _tag: 'Work', attempt: phase.work.attempt, found: finding })) }
        return { step, result: apply(taskEvent(project, task,
          liveSession(project, phase.work.assignment.actor.key)
            ? { _tag: 'Session', key: phase.work.assignment.actor.key } : { _tag: 'Human' },
          'Requested', 'stopped', { _tag: 'Review', queuedIn: phase.work.assignment.queuedIn, found: finding })) }
      }
      return { step, result: Result.fail(refuse('WrongMove', Rationale.make('No stop.'))) }
    case 'Split':
      return { step, result: apply(taskEvent(project, task, actorFor(project, task), 'Raised', 'split', {
        why: 'Cut the brief into parts.', reviewFit: 'One pass reviews the parts.',
        parts: [part(task, 'task:drive-one'), part(task, 'task:drive-two')],
      })) }
    case 'Interference':
      // The sender handles an interference by dropping the raised task with its finding.
      return { step, result: apply(taskEvent(project, task, actorFor(project, task), 'Raised', 'drop', {
        why: 'Interference stopped the work.', found: finding,
      })) }
    case 'DraftFix':
      return { step, result: driveContract(project, task, true) }
    case 'Contract':
      // The parent role drafts the contract the dependent part waits for. A plain contract
      // wait needs only the draft; a leaf's ContractWrong fix also submits the replacement.
      return { step, result: driveContract(project, task, leafContractWrong(task)) }
    default:
      return { step, result: Result.fail(refuse('WrongMove', Rationale.make('Not a task move: ' + step.for))) }
  }
}

// The shown Contract/DraftFix step is completable: the parent's role drafts the parent's
// contract. A leaf's ContractWrong fix belongs to that contract, so submitting the draft is
// the whole fix step; a plain contract wait needs only the draft.
const driveContract = (
  project: Project, task: Task, submit: boolean,
): Result.Result<Project, Refusal> => {
  if (submit && !leafContractWrong(task) && fixKind(task) !== 'Contract')
    return Result.fail(refuse('WrongMove', Rationale.make('No proposal fix here.')))
  const parent = parentOf(project, task.key)
  if (!parent || parent.work._tag !== 'Parent')
    return Result.fail(refuse('WrongMove', Rationale.make('No parent contract.')))
  const key = ProposalKey.make('proposal:driven-fix')
  const value = { _tag: 'Contract' as const, promises: ['The parts keep their new promise.'], basis: { _tag: 'None' as const } }
  const actor = liveFor(project, staffOf(project, taskRole(parent))?.key)
  if (!actor) return Result.fail(refuse('WrongActor', Rationale.make('No parent role session.')))
  const number = eventNumber(project)
  const open = Schema.decodeUnknownSync(ProposalEvent)({
    number, actor: { _tag: 'Session', key: actor.key }, read: ReadPosition.make(Number(project.read) - 1), at,
    line: 'Proposal', key, from: null, move: 'open',
    input: { subject: { _tag: 'Contract', parent: parent.key }, previous: { _tag: 'None' }, value },
  })
  const opened = applyProposalMove(project, open)
  if (Result.isFailure(opened) || !submit) return opened
  const submittedEvent = Schema.decodeUnknownSync(ProposalEvent)({
    number: EventNumber.make(Number(number) + 1), actor: { _tag: 'Session', key: actor.key },
    read: ReadPosition.make(Number(number)), at,
    line: 'Proposal', key, from: 'Drafting', move: 'submit',
    input: { value, risk: { _tag: 'None' } },
  })
  const submitted = applyProposalMove(opened.success, submittedEvent)
  if (Result.isFailure(submitted)) return submitted
  // M2: a leaf's ContractWrong fix belongs to the raised leaf, not only to its parent's
  // contract line. The submitted contract must be the leaf's pending fix; otherwise the
  // shown Contract/DraftFix step is a dead end that leaves the same step due.
  if (pendingFix(submitted.success, task.key) === undefined)
    return Result.fail(refuse('WrongMove', Rationale.make('The submitted contract is not the raised leaf’s fix.')))
  return submitted
}

// Fold a changed task back into the project and keep the project's read at the move.
export const foldTask = (project: Project, task: Task): Project =>
  copyProjectGuidance(project, { ...project, tasks: new Map(project.tasks).set(task.key, task),
    read: ReadPosition.make(Number(project.read) + 1) })
