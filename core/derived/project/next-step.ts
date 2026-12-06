import { Result } from 'effect'
import {
  actorFor, type ReadPosition, activeRunCount, currentQuestion, parentOf, runConcurrency, runRoot, sameActor, liveSession, proposalLine, questionLine, staffOf, taskLine, humanByName, taskReviewHuman, activeWork, unsettledAttempt,
  contractFixParent, fixDuty, pendingContract, pendingFix, pipelineStaff, raisedReason, senderOf, takeAsIsEligibility, taskMembership, taskRole, taskStart, type LiveSession, type Owner, type Project, type Proposal, type Question, type QuestionEvent, type Of, type RelayedAct, type Task, type StoredEvent, type Timestamp,
} from '../../schema/project.ts'
import { lastSessionAct } from './session-read.ts'
import { mayAssignTaskReview } from './review.ts'
import { questionRetirement } from '../../state/required-following.ts'
import { runBudgetStatus } from './usage.ts'

export type Selection =
  | { readonly _tag: 'Awaiting' }
  | { readonly _tag: 'Introduction'; readonly subject: Project; readonly read: Of<typeof ReadPosition> }
  | {
      readonly _tag: 'Available'
      readonly subject: { readonly _tag: 'Task'; readonly task: Task } | { readonly _tag: 'Question'; readonly question: Question; readonly owner: QuestionEvent['owner'] }
        | { readonly _tag: 'Proposal'; readonly proposal: Proposal } | { readonly _tag: 'Act'; readonly act: RelayedAct }
      readonly for: 'Report' | 'Answer' | 'Choose' | 'Review' | 'Assign' | 'Split' | 'Assess' | 'TryAgain' | 'DraftFix' | 'Contract' | 'Stop' | 'Interference'
      readonly read: Of<typeof ReadPosition>
    }

const currentSession = (project: Project, authority: LiveSession): LiveSession | undefined => {
  const session = liveSession(project, authority.key)
  return session?.staff === authority.staff ? session : undefined
}

export const questionsFor = (project: Project, authority: LiveSession | Of<typeof Owner>) => {
  if (project.phase._tag === 'Ended') return []
  const current = authority._tag === 'Live' ? currentSession(project, authority) : undefined
  const actor = authority._tag === 'Human' ? { _tag: 'Human' } as const : current && actorFor(project, { _tag: 'Session', key: current.key })
  if (!actor) return []
  const due = (owner: QuestionEvent['owner'], questions: Iterable<Question>) =>
    [...questions].filter((question) =>
      questionLine[question.state._tag].owes === 'Recipient' && sameActor(question.to, actor),
    ).map((question) => ({ question, owner }))
  return [
    ...due({ _tag: 'Project' }, project.questions.values()),
    ...[...project.proposals.values()].flatMap((proposal) => due({ _tag: 'Proposal', key: proposal.key },
      [...proposal.questions.values()].filter((question) => currentQuestion(proposal, question)))),
    // Only a task open to questions owes one; a replaced or dropped task, and every task under
    // one, retires its question.
    ...[...project.tasks.values()].filter((task) => questionRetirement(project, task) === undefined)
      .flatMap((task) => due({ _tag: 'Task', key: task.key }, task.questions.values())),
  ].sort((a, b) => a.question.changedIn - b.question.changedIn)
}

export const acceptedDirections = (project: Project) => {
  const accepted = [...project.proposals.values()].flatMap(({ phase, basis, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction'
      ? [{ version: { number: phase.number, acceptedIn: phase.acceptedIn, value: subject.value }, basis }] : [],
  )
  const superseded = new Set(accepted.flatMap(({ basis }) => basis._tag === 'Version' ? [basis.version.acceptedIn] : []))
  return accepted.map(({ version }) => version).filter(({ acceptedIn }) => !superseded.has(acceptedIn))
}

// A stop the session asked for and has not yet carried out comes before everything else.
const pendingStop = (project: Project, current: LiveSession | undefined): Task | undefined => {
  if (current === undefined) return undefined
  return [...project.tasks.values()].find((task) => {
    const phase = task.phase
    // A replaced part is off the line; a pending stop on it owes nobody.
    if (phase._tag !== 'Requested' || taskMembership(project, task) !== 'Current') return false
    return phase.target._tag === 'Work' ? phase.target.session === current.key
      : phase.target.assignment.actor.key === current.key
  })
}

export type AvailableStep = Extract<Selection, { _tag: 'Available' }>

// Every step that is due for the authority, oldest change first, is the same derivation the
// single next step takes its head from: the owner's list is not a second model.
export const availableSteps = (
  project: Project, authority: LiveSession | Of<typeof Owner>,
  events: readonly StoredEvent[] = [], now?: Of<typeof Timestamp>,
): readonly AvailableStep[] => {
  if (project.phase._tag === 'Ended') return []
  const current = authority._tag === 'Live' ? currentSession(project, authority) : undefined
  const stopped = pendingStop(project, current)
  const owes = (task: Task): boolean => {
    if (!current || !activeWork(project)) return false
    const { phase } = task
    switch (taskLine[phase._tag].owes) {
      case 'Assignee':
        if (phase._tag === 'Working') return phase.attempt.actor.key === current.key
        // A run's own facts hold its items like any other start refusal: no pickup past
        // its concurrency or its spent budget.
        {
          const root = runRoot(project, task)
          const limit = runConcurrency(root)
          if (limit !== undefined && activeRunCount(project, root) >= limit) return false
          if (events.length > 0 && runBudgetStatus(project, task, events, now).spent === 'Used') return false
        }
        return taskStart(project, task).mayStart === 'Ready' &&
          staffOf(project, taskRole(task))?.key === current.staff
      default:
        return false
    }
  }
  const due: AvailableStep[] = []
  if (stopped) due.push({ _tag: 'Available', subject: { _tag: 'Task', task: stopped }, for: 'Stop', read: project.read })
  // Every question the authority owes is due; nextStep takes the list's head, so the oldest
  // question still comes first and the rest wait their turn behind it.
  for (const question of questionsFor(project, authority))
    due.push({ _tag: 'Available', subject: { _tag: 'Question', ...question }, for: 'Answer', read: project.read })
  const pipeline = current && activeWork(project) && pipelineStaff(project)?.key === current.staff
  const actor = authority._tag === 'Human' ? { _tag: 'Human' } as const : current && actorFor(project, { _tag: 'Session', key: current.key })
  for (const task of project.tasks.values()) {
    if (taskMembership(project, task) !== 'Current') continue
    const sender = senderOf(project, task)
    const split = actor && sender && sameActor(sender, actor) &&
      task.phase._tag === 'Raised' && (raisedReason(task.phase) === 'TooBig' || raisedReason(task.phase) === 'WrongTask')
    const subject = { _tag: 'Task', task } as const
    const fix = pipeline && fixDuty(project, task)
    // A dropped task whose finding is missing still owes its sender the settle move; the
    // Stop step is that move, the same word the sender's live stop uses.
    const settling = task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined &&
      actor !== undefined && sender !== undefined && sameActor(sender, actor) !== undefined
    const waitingParent = task.phase._tag === 'Sent' && taskStart(project, task).admission === 'Contract'
      ? parentOf(project, task.key) : undefined
    // The staff serving the parent's role writes the promises the dependent part waits for.
    const contract = current && waitingParent && staffOf(project, waitingParent.role)?.key === current.staff
    // A leaf raised for a broken promise names the parent contract its role must replace;
    // one open replacement is the proposal step, not a second request.
    const contractFixWork = task.work._tag === 'Parent' && task.phase._tag === 'Split' ? task.work : undefined
    const contractFixPart = current && contractFixWork !== undefined &&
      staffOf(project, task.role)?.key === current.staff && pendingContract(project, task.key) === undefined
      ? contractFixWork.partition.parts.map(({ task: key }) => project.tasks.get(key)).find((part) =>
        part !== undefined && taskMembership(project, part) === 'Current' &&
        contractFixParent(project, part)?.key === task.key)
      : undefined
    if (contract) due.push({ _tag: 'Available', subject, for: 'Contract', read: project.read })
    else if (contractFixPart) due.push({
      _tag: 'Available', subject: { _tag: 'Task', task: contractFixPart }, for: 'Contract', read: project.read,
    })
    else if (task.phase._tag === 'Raised' && raisedReason(task.phase) === 'Interference' && actor && sender && sameActor(sender, actor))
      due.push({ _tag: 'Available', subject, for: 'Interference', read: project.read })
    else if (split) due.push({ _tag: 'Available', subject, for: 'Split', read: project.read })
    else if (fix) due.push({ _tag: 'Available', subject, for: fix, read: project.read })
    else if (authority._tag === 'Human' && task.phase._tag === 'Raised' && !pendingFix(project, task.key) &&
        (sender?._tag === 'Human' || takeAsIsEligibility(task.phase) === 'Allowed' ||
          raisedReason(task.phase) === 'Budget'))
      due.push({ _tag: 'Available', subject, for: 'Choose', read: project.read })
    else if (settling) due.push({ _tag: 'Available', subject, for: 'Stop', read: project.read })
    else if (owes(task)) due.push({ _tag: 'Available', subject, for: 'Report', read: project.read })
    // A stage whose reviewer role is served by this person owes that person's review facts.
    // The owner is the only human who can access the project, so only the owner has a review step.
    // Both lookups must name a member: two missing people are not the same person.
    else if (authority._tag === 'Human' && authority.name === project.owner.name &&
        task.phase._tag === 'Reviewing' &&
        task.phase.assignment._tag === 'Waiting' &&
        taskReviewHuman(project, task) !== undefined &&
        humanByName(project, authority.name)?.key === taskReviewHuman(project, task)?.key)
      due.push({ _tag: 'Available', subject, for: 'Review', read: project.read })
    else if (current && Result.isSuccess(mayAssignTaskReview(project, task, current)))
      due.push({ _tag: 'Available', subject, for: 'Assign', read: project.read })
  }
  for (const proposal of project.proposals.values()) {
    const duty = proposalLine[proposal.phase._tag].owes
    const owner = duty === 'Owner' && actor?._tag === 'Human'
    const proposer = actorFor(project, proposal.proposer)
    const proposing = duty === 'Proposer' && actor && proposer && sameActor(proposer, actor)
    if (owner || (proposing && proposal.subject._tag !== 'Fix')) due.push({ _tag: 'Available', subject: { _tag: 'Proposal', proposal },
      for: actor?._tag === 'Human' ? 'Choose' : 'Report', read: project.read })
  }
  if (authority._tag === 'Human')
    for (const act of project.acts.values())
      if (act.phase._tag === 'Asked') due.push({ _tag: 'Available', subject: { _tag: 'Act', act }, for: 'Choose', read: project.read })
  const since = ({ subject }: AvailableStep) =>
    (subject._tag === 'Task' ? subject.task : subject._tag === 'Question' ? subject.question
      : subject._tag === 'Act' ? subject.act : subject.proposal).changedIn
  return due.sort((left, right) => since(left) - since(right))
}

export const nextStep = (
  project: Project, authority: LiveSession | Of<typeof Owner>, events: readonly StoredEvent[], on?: Of<typeof ReadPosition>,
): Selection => {
  if (project.phase._tag === 'Ended') return { _tag: 'Awaiting' }
  const current = authority._tag === 'Live' ? currentSession(project, authority) : undefined
  if (current && (on === undefined || on < current.startedIn) && !lastSessionAct(current, events))
    return { _tag: 'Introduction', subject: project, read: project.read }
  const stopped = pendingStop(project, current)
  if (stopped) return { _tag: 'Available', subject: { _tag: 'Task', task: stopped }, for: 'Stop', read: project.read }
  return availableSteps(project, authority, events)[0] ?? { _tag: 'Awaiting' }
}
