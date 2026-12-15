import { checkSender } from './task-tree.ts'
import { addedBudget, type History } from './history.ts'
import { Result } from 'effect'
import {
  Rationale, RetryCount, acceptedVersion, assessmentEligibility, budgetAddProblem, takeAsIsEligibility, isParentTask, liveSession, pendingFix, pipelineStaff, raisedReason, refuse, relayedMove, runLimit, runRoot, staffedIn, taskRole,
  type Project, type ProposalValue, type Refusal, type Staff, type Task, type TaskEvent, type LeafTask, type ParentTask,
} from '../schema/project.ts'

type RaisedMove = Exclude<Extract<TaskEvent, { from: 'Raised' }>, { move: 'split' | 'back' }>

export const applyRaisedMove = (
  project: Project, task: Task, event: RaisedMove, history: History,
  enterLeaf: (phase: LeafTask['phase'], fields?: Partial<Pick<Task, 'direction' | 'retryCount' | 'automaticRetry'>>) => Result.Result<Task, Refusal>,
  enterParent: (phase: ParentTask['phase'], fields?: Partial<Pick<Task, 'direction' | 'retryCount'>>) => Result.Result<Task, Refusal>,
): Result.Result<Task, Refusal> => {
  const wrong = () => Result.fail(refuse('WrongMove', Rationale.make('That choice does not follow the current Raised case.')))
  const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('Use the pipeline’s live session or the owner’s choice for this move.')))
  const { actor, move, read } = event
  if (task.phase._tag !== 'Raised') return wrong()
  const raised = task.phase
  const pending = pendingFix(project, task.key)
  if (pending && pending.changedIn > read)
    return Result.fail(refuse('Stale', Rationale.make('Read the current fix proposal before acting on the task.')))
  if (move === 'drop') return Result.flatMap(checkSender(project, task, actor, read, history.guidance,
    relayedMove(project, event.number, 'Drop') !== undefined), () => {
    const { retained } = raised
    const observed = retained._tag === 'Retained' && retained.result._tag === 'Attempt'
      ? { _tag: 'Present' as const, result: retained.result } : { _tag: 'None' as const }
    // A Brief raise's finding observes the attempt the raise names, so the drop keeps it. A
    // Work raise's finding observes the attempt the raise replaced, not the raised attempt:
    // the drop's own finding is the one that settles the raised attempt.
    const found = (raised.cause._tag === 'Brief' || raised.cause._tag === 'Budget') && raised.found._tag !== 'None'
      ? raised.found : event.input.found
    const dropped = { _tag: 'Dropped', why: event.input.why, observed, found,
      lastAttempt: raised.attempt } as const
    return isParentTask(task) ? enterParent(dropped) : enterLeaf(dropped)
  })
  if (move === 'takeAsIs') {
    if (actor._tag !== 'Human') return wrongActor()
    const { retained } = raised
    if (retained._tag !== 'Retained' || takeAsIsEligibility(raised) !== 'Allowed') return wrong()
    const { result, outcomes } = retained
    const done = { _tag: 'Done', outcomes, accepted: { _tag: 'Owner', why: event.input.why } } as const
    return result._tag === 'CollectedResults' ? enterParent({ ...done, result }) : enterLeaf({ ...done, result })
  }
  if (move === 'addBudget') {
    // Extending the limit is the owner's act on a Budget raise: a positive dimension, then the
    // run resumes where it left off (a parent re-enters Split to pick its items up again).
    if (actor._tag !== 'Human') return wrongActor()
    if (raised.cause._tag !== 'Budget') return wrong()
    const { tokens, minutes } = event.input.value
    if (tokens._tag === 'Unlimited' && minutes._tag === 'Unlimited')
      return Result.fail(refuse('InvalidInput', Rationale.make('Add a positive token or minute amount to extend the budget.')))
    const root = runRoot(project, task)
    const problem = budgetAddProblem(runLimit(root, addedBudget(history, root.key)), event.input.value)
    if (problem !== undefined) return Result.fail(refuse('InvalidInput', problem))
    if (isParentTask(task))
      return enterParent({ _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: raised.attempt })
    const { retained } = raised
    return enterLeaf({ _tag: 'Sent', feedback: { _tag: 'None' },
      previous: retained._tag === 'Retained' && retained.result._tag === 'Attempt'
        ? { _tag: 'Present', result: retained.result } : { _tag: 'None' },
      lastAttempt: raised.found._tag !== 'None' ? { _tag: 'None' } : raised.attempt })
  }
  const { fix, retained } = raised
  if (move === 'applyFix') {
    if (actor._tag !== 'Human') return wrongActor()
    const proposal = project.proposals.get(event.input.proposal)
    const linked = proposal?.subject._tag === 'Fix' ? proposal.subject.task === task.key
      : proposal?.subject._tag === 'Contract' ? proposal.subject.parent === task.key : false
    if (!proposal || !linked) return wrong()
    if (fix._tag !== 'Assessed' || proposal.phase._tag !== 'Accepted' ||
        proposal.changedIn <= task.changedIn || proposal.changedIn > read) {
      return wrong()
    }
    const version = acceptedVersion(proposal)
    if (!version) return wrong()
    if (version.value._tag === 'Contract') {
      const [evidence] = raised.cause._tag === 'Work' ? raised.cause.evidence : []
      if (!isParentTask(task) || retained._tag !== 'Retained' || retained.result._tag !== 'CollectedResults' ||
          retained.feedback._tag !== 'BrokenPromise' || !evidence) return wrong()
      const cited = retained.outcomes.flatMap((outcome) =>
        outcome._tag === 'Breaks' && outcome.criterion._tag === 'Contract'
          ? [{ text: outcome.criterion.text, evidence: outcome.evidence }] : [])
      return enterParent({
        _tag: 'Split',
        feedback: { _tag: 'BrokenPromise', promises: cited.length
          ? [cited[0]!, ...cited.slice(1)]
          : [{ text: retained.feedback.promises[0]!.text, evidence }] },
        lastAttempt: { _tag: 'None' },
      }, { retryCount: RetryCount.make(task.retryCount + 1) })
    }
    if (version.value._tag === 'Direction') {
      if (proposal.changedIn !== Number(read)) { return wrong() }
      const direction = { number: version.number, acceptedIn: version.acceptedIn, value: version.value }
      if (isParentTask(task)) {
        if (retained._tag !== 'Retained' || retained.result._tag !== 'CollectedResults') return wrong()
        return enterParent({ _tag: 'ReadyToReview', result: retained.result, basis: { _tag: 'None' } },
          { direction, retryCount: RetryCount.make(0) })
      }
      return enterLeaf({ _tag: 'Sent', feedback: { _tag: 'None' },
        previous: retained._tag === 'Retained' && retained.result._tag === 'Attempt'
          ? { _tag: 'Present', result: retained.result } : { _tag: 'None' },
        lastAttempt: raised.attempt }, {
        direction, retryCount: RetryCount.make(0),
      })
    }
    if (isParentTask(task)) return wrong()
    if (version.value._tag !== 'Staffing' || read !== version.acceptedIn + 1 || staffedIn(project, history.guidance) !== version.acceptedIn ||
        retained._tag !== 'Retained') return wrong()
    return enterLeaf({ _tag: 'Sent', feedback: retained.feedback, previous: retained.result._tag === 'Attempt'
          ? { _tag: 'Present', result: retained.result } : { _tag: 'None' },
        lastAttempt: raised.attempt }, { retryCount: RetryCount.make(0) })
  }
  const session = actor._tag === 'Session' ? liveSession(project, actor.key) : undefined
  const ownerTryAgain = move === 'tryAgain' && actor._tag === 'Human' &&
    relayedMove(project, event.number, 'TryAgain') !== undefined
  if (!ownerTryAgain && (!session || session.staff !== pipelineStaff(project, history.guidance)?.key)) return wrongActor()
  if (session && read < session.startedIn) return Result.fail(refuse('Stale', Rationale.make('Read this case from the live pipeline session.')))
  if (move === 'tryAgain') {
    if (isParentTask(task) || fix._tag !== 'Assessed' || fix.assessment.missed === 'Guidance' ||
        task.automaticRetry._tag !== 'Available' || retained._tag !== 'Retained' || pending) return wrong()
    return enterLeaf({ _tag: 'Sent', feedback: retained.feedback, previous: retained.result._tag === 'Attempt'
          ? { _tag: 'Present', result: retained.result } : { _tag: 'None' },
        lastAttempt: raised.attempt }, { retryCount: RetryCount.make(0), automaticRetry: { _tag: 'Used' } })
  }
  if (assessmentEligibility(raised) !== 'Allowed') return wrong()
  const { missed } = event.input
  // A parent has no Sent attempt; only a guidance fix can repair its retained collection.
  if (isParentTask(task) && missed !== 'Guidance') return wrong()
  if (missed === 'Staff' && (retained._tag !== 'Retained' || retained.feedback._tag !== 'Review')) return wrong()
  if (pending && (pending.phase._tag !== 'Drafting' || pending.phase.feedback._tag !== 'Owner' ||
      pending.changedIn <= task.changedIn)) return wrong()
  const assessed = { fix: { _tag: 'Assessed', assessment: event.input } } as const
  if (isParentTask(task)) {
    if (task.phase._tag !== 'Raised') return wrong()
    return enterParent({ ...task.phase, ...assessed })
  }
  if (task.phase._tag !== 'Raised') return wrong()
  return enterLeaf({ ...task.phase, ...assessed })
}

// The first submission and revised drafts use the same leaf-scoped check.
export const fixKind = (task: Task) => {
  if (task.phase._tag !== 'Raised' || task.phase.fix._tag === 'Unassessed') return undefined
  switch (task.phase.fix.assessment.missed) {
    // A leaf has no contract of its own: its broken promise is fixed by the parent’s
    // role drafting a replacement contract, never by a Fix proposal on the leaf.
    case 'Guidance': return raisedReason(task.phase) === 'ContractWrong'
      ? task.work._tag === 'Leaf' ? undefined : 'Contract'
      : 'Direction'
    case 'Staff':
    case 'MovingArtifact': return task.work._tag === 'Leaf' && task.automaticRetry._tag === 'Used' ? 'Staffing' : undefined
  }
}

export const staffForFix = (task: Task, value: Extract<ProposalValue, { _tag: 'Staffing' }>) =>
  [...value.staff.values()].find((member): member is Staff =>
    member._tag === 'Staff' && member.roles.includes(taskRole(task)))
