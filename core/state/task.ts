import { Result, Schema } from 'effect'
import { changedPartition, checkSender, validatePartition } from './task-tree.ts'
import { applyRaisedMove } from './raised.ts'
import { addedBudget, adoptedIn, completionBefore, runOpenedAt, runSpentTokens, type History } from './history.ts'
import { hostGroupRunning, hostTaskGroups, nextHostReview } from './host-review.ts'
import { collectParts, quoteAt, resolveResult, reusable } from './parent-review.ts'
import { completedResultOf, latestApplicable, recheckPlan, staleCollection, supersedePlan } from './guidance-changes.ts'
import { reviewMove, reviewTask } from './task-review.ts'
import {
  Attempt, AttemptNumber, ContractPin, EventNumber, Name, FoundField, Operation, Rationale, artifactAdmissionProblem, ReadPosition, RetryCount, ReviewAssignment, applicableContract, budgetAddProblem, carriedResults, carriedKeys, reviewReturn, raisedReason, staffOf, attemptToDrop, attemptToObserve, edge, liveSession, parentOf, partitionOf, refuse, relayedMove, settingsOf, staffOfSession, subagentCapacity, taskDropDisposition, taskDropNotice, taskDropRequest, taskMembership, taskLine, taskCommandRules, activeWork, staffedIn, taskRole, taskReviewer, taskReviewStaff, taskStart, unsettledAttempt, activeRunCount, budgetSpent, runConcurrency, runLimit, runRoot, workSession,
  type LeafTask, type Of, type ParentTask, type PreviousResult, type Project, type Refusal, type ReviewFeedback, type Staff, type Task, type TaskEvent, type TaskPhase, type TaskState, type Timestamp,
} from '../schema/project.ts'

const wrongMove = () => Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the current task phase.')))
const wrongActor = () => Result.fail(refuse('WrongActor', Rationale.make('The actor does not serve the assigned task role.')))
const retired = () => Result.fail(refuse('RetiredSession', Rationale.make('Use the current live task session.')))
const noChild = () => Result.fail(refuse('NoCapacity', Rationale.make('The staff has no free subagent slot.')))
const stale = () => Result.fail(refuse('Stale', Rationale.make('The task changed after it was read. Run work wait before trying again.')))
const subagentFull = (project: Project, staff: Staff): boolean => {
  const limit = staff.subagents._tag === 'Present' ? Number(staff.subagents.count) : 0
  return Number(subagentCapacity(project, staff).usedSubagents) >= limit
}

// A dependent parallel start pins the exact accepted contract it was admitted under.
const contractFor = (project: Project, task: Task, read: Of<typeof ReadPosition>): Of<typeof ContractPin> => {
  const parent = parentOf(project, task.key)
  if (parent?.work._tag !== 'Parent') return { _tag: 'None' }
  const part = parent.work.partition.parts.find(({ task: key }) => key === task.key)
  if (part?.order._tag !== 'Parallel') return { _tag: 'None' }
  const contract = applicableContract(project, parent, read)
  return contract ? { _tag: 'Present', version: contract } : { _tag: 'None' }
}
const pinnedAttempt = (project: Project, task: Task, attempt: Of<typeof Attempt>, read: Of<typeof ReadPosition>) => {
  const contract = contractFor(project, task, read)
  return contract._tag === 'Present' ? { ...attempt, contract } : attempt
}

// The result a Budget raise keeps so the owner can take it as is: a split keeps its finished
// parts and carried results as one collection (or the collection its feedback already names),
// a leaf keeps the result it reported with the feedback it carries.
const parentBudgetRetained = (
  project: Project, history: History, task: Task, before: Extract<TaskPhase, { _tag: 'Split' }>, number: Of<typeof EventNumber>,
): Extract<ParentTask['phase'], { _tag: 'Raised' }>['retained'] => {
  if (task.work._tag !== 'Parent') return { _tag: 'NoResult' }
  const done = task.work.partition.parts.flatMap(({ task: key }) => {
    const part = project.tasks.get(key)
    return part?.phase._tag === 'Done' && taskMembership(project, part) === 'Current'
      ? [{ task: part.key, doneIn: part.changedIn }] : []
  })
  const carried = carriedResults(project, task).map((part) => ({ task: part.key, doneIn: part.changedIn }))
  const results = [...done, ...carried]
  const first = results[0]
  if (first) return {
    _tag: 'Retained',
    result: {
      _tag: 'CollectedResults', reportedIn: number, results: [first, ...results.slice(1)],
      feedback: { _tag: 'None' }, retryLimit: settingsOf(project, history.guidance).retryLimit,
    },
    outcomes: [], feedback: { _tag: 'None' },
  }
  if (before.feedback._tag === 'Review')
    return { _tag: 'Retained', result: before.feedback.result, outcomes: [], feedback: { _tag: 'None' } }
  return { _tag: 'NoResult' }
}

const leafBudgetRetained = (
  before: { readonly previous: Of<typeof PreviousResult>; readonly feedback: Of<typeof ReviewFeedback> },
): Extract<LeafTask['phase'], { _tag: 'Raised' }>['retained'] =>
  before.previous._tag === 'Present'
    ? { _tag: 'Retained', result: before.previous.result, outcomes: [], feedback: before.feedback }
    : { _tag: 'NoResult' }

// The engine raises Budget only on a run root, and only while its run is spent at this instant.
const budgetSpentNow = (
  project: Project, task: Task, history: History, at: Of<typeof Timestamp>,
): boolean => {
  if (parentOf(project, task.key) !== undefined) return false
  const opened = runOpenedAt(history, task.key)
  const limit = runLimit(task, addedBudget(history, task.key))
  const elapsedMs = opened === undefined ? 0 : Math.max(0, at.epochMilliseconds - opened.epochMilliseconds)
  return limit !== undefined && budgetSpent(limit, runSpentTokens(history, task.key), elapsedMs)._tag === 'Used'
}

// One `track` event is one status change. A new handle begins NotStarted; an existing handle
// moves NotStarted -> Running -> Succeeded | Failed and never leaves a terminal status. A
// retry is a new handle that names the failed operation it replaces, so a failed kind is
// never silently restarted as a fresh operation.
const earlierOperations = (task: Task): readonly Of<typeof Operation>[] => {
  if (task.phase._tag !== 'Working') return []
  return [
    ...(task.phase.lastAttempt._tag === 'Attempted' ? task.phase.lastAttempt.operations : []),
    ...(task.phase.previous._tag === 'Present' ? task.phase.previous.result.attempt.operations : []),
  ]
}

const runningOperation = (attempt: Of<typeof Attempt>): Of<typeof Operation> | undefined =>
  attempt.operations.find(({ status }) => status._tag === 'Running')
const settleRunning = () => Result.fail(refuse('InvalidEvidence', Rationale.make(
  'Settle the attempt’s Running operation with work track before the result: report it Succeeded or Failed with evidence.')))

const trackOperation = (
  attempt: Of<typeof Attempt>, operation: Of<typeof Operation>, earlier: readonly Of<typeof Operation>[],
): Of<typeof Attempt> | undefined => {
  const existing = attempt.operations.find(({ handle }) => handle === operation.handle)
  if (existing) {
    if (existing.kind !== operation.kind) return undefined
    if (existing.status._tag === operation.status._tag) return undefined
    const tracked = { ...existing, status: operation.status }
    if (existing.status._tag === 'NotStarted' && operation.status._tag === 'Running')
      return { ...attempt, operations: attempt.operations.map((candidate) =>
        candidate.handle === operation.handle ? tracked : candidate) }
    if (existing.status._tag === 'Running' && (operation.status._tag === 'Succeeded' || operation.status._tag === 'Failed'))
      return { ...attempt, operations: attempt.operations.map((candidate) =>
        candidate.handle === operation.handle ? tracked : candidate) }
    return undefined
  }
  if (operation.status._tag !== 'NotStarted') return undefined
  const known = [...earlier, ...attempt.operations]
  if (known.some(({ handle }) => handle === operation.handle)) return undefined
  if (operation.previous._tag === 'Present') {
    const previousHandle = operation.previous.handle
    const previous = known.find(({ handle }) => handle === previousHandle)
    if (!previous || previous.kind !== operation.kind || previous.status._tag !== 'Failed') return undefined
  } else if (known.some(({ kind, status }) => kind === operation.kind && status._tag === 'Failed')) {
    return undefined
  }
  return { ...attempt, operations: [...attempt.operations, operation] }
}

// A later parent part returns to its fresh Split and collects its own parts again.
export const reopenedParent = (task: Of<typeof Task>): Of<typeof Task> | undefined =>
  task.work._tag === 'Parent'
    ? { ...(task as ParentTask), phase: { _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } } }
    : undefined

// An acceptance supersedes the group's open recheck when any member's basis is replaced.
// Stopping the group's one child ends the assignment for every member (B19), so a member
// whose own basis did not change may still return to the queue without a new acceptance.
const groupSuperseded = (project: Project, history: History, task: Task): boolean => {
  const phase = task.phase
  if (phase._tag !== 'Reviewing') return false
  const { queuedIn } = phase.assignment
  return [...project.tasks.values()].some((member) => {
    const open = member.phase
    return open._tag === 'Reviewing' && open.assignment.queuedIn === queuedIn &&
      open.basis._tag === 'Recheck' && supersedePlan(project, history.guidance, member, open.basis) !== undefined
  })
}

export const applyTaskMove = (
  project: Project, task: Task, event: Exclude<TaskEvent, { from: null }>, history: History,
  dispatch?: Of<typeof EventNumber>,
): Result.Result<Task, Refusal> => {
  const { actor, move, number, read } = event
  if (!activeWork(project) || taskMembership(project, task) !== 'Current') return wrongMove()
  const before = task.phase
  const session = actor._tag === 'Session' ? liveSession(project, actor.key) : undefined
  type Fields = Partial<Pick<Task, 'direction' | 'retryCount' | 'summary' | 'brief' | 'automaticRetry'>>
  const entered = (state: TaskState, fields: Fields = {}): Result.Result<Task, Refusal> => {
    if (edge(taskLine, before._tag, move, state.phase._tag) !== 'Allowed') { return wrongMove() }
    return Result.succeed({ ...task, ...fields, ...state, changedIn: number })
  }
  const enterLeaf = (phase: LeafTask['phase'], fields?: Fields) =>
    task.work._tag === 'Leaf' ? entered({ work: task.work, phase }, fields) : wrongMove()
  const enterParent = (phase: ParentTask['phase'], fields?: Fields) =>
    task.work._tag === 'Parent' ? entered({ work: task.work, phase }, fields) : wrongMove()
  const pending = taskDropRequest(task)
  const stopSession = pending === undefined ? undefined : workSession(pending)
  if (pending && move !== 'stopped' && move !== 'close' && move !== 'raise') {
    if (session?.key === stopSession) return Result.fail(refuse('WrongMove', taskDropNotice(pending)))
    return wrongMove()
  }
  if (task.changedIn > read) return stale()
  if (before._tag !== event.from) { return wrongMove() }
  const drop = (why: typeof Rationale.Type, found: Of<typeof FoundField>) => {
    // The dropped result is its observation: reporting before the drop settles the attempt.
    // A Sent task's retained result (the tryAgain state) is that settled observation; carrying
    // None here would report an already-settled attempt as unsettled.
    const observed = before._tag === 'Sent'
      ? before.lastAttempt._tag === 'Attempted' && before.previous._tag === 'Present' &&
        Number(before.previous.result.attempt.number) === Number(before.lastAttempt.number)
        ? before.previous : { _tag: 'None' as const }
      : before._tag === 'ReadyToReview' || before._tag === 'Reviewing'
        ? before.result._tag === 'Attempt' ? { _tag: 'Present' as const, result: before.result } : { _tag: 'None' as const }
        : before._tag === 'Raised' && before.retained._tag === 'Retained' && before.retained.result._tag === 'Attempt'
          ? { _tag: 'Present' as const, result: before.retained.result } : { _tag: 'None' as const }
    const lastAttempt = before._tag === 'Sent' || before._tag === 'Split' ? before.lastAttempt
      : before._tag === 'Working' ? { _tag: 'Attempted' as const, number: before.attempt.number,
        operations: before.attempt.operations }
        : before._tag === 'Raised' ? before.attempt
          : before._tag === 'ReadyToReview' || before._tag === 'Reviewing'
            ? before.result._tag === 'Attempt'
              ? { _tag: 'Attempted' as const, number: before.result.attempt.number,
                operations: before.result.attempt.operations } : { _tag: 'None' as const }
            : { _tag: 'None' as const }
    const phase = { _tag: 'Dropped', why, observed, found, lastAttempt } as const
    return task.work._tag === 'Parent' ? enterParent(phase) : enterLeaf(phase)
  }
  const missingFound = (attempt: Of<typeof AttemptNumber>) => Result.fail(refuse('InvalidEvidence',
    Rationale.make('Report what attempt ' + attempt + ' found and what you looked at: Finished, NotStarted or Partly with observation evidence.')))
  // A dropped task whose started attempt was never observed owes its sender the finding. The
  // session already ended, so the sender reports it now; this is the drop's own settle move.
  if (event.move === 'drop' && event.from === 'Dropped') {
    const attempt = unsettledAttempt(task)
    if (before._tag !== 'Dropped' || attempt === undefined) return wrongMove()
    // Who may drop comes before what the drop must state: a wrong actor learns nothing.
    const sender = checkSender(project, task, actor, read, history.guidance)
    if (Result.isFailure(sender)) return Result.fail(sender.failure)
    // The settle reports the finding under the drop's recorded reason; it never rewrites it.
    if (event.input.why !== before.why)
      return Result.fail(refuse('InvalidInput', Rationale.make('Report the finding under the task’s recorded drop reason.')))
    if (event.input.found._tag === 'None') return missingFound(attempt)
    const phase = { ...before, found: event.input.found } as const
    return task.work._tag === 'Parent' ? enterParent(phase) : enterLeaf(phase)
  }
  if (event.move === 'addBudget' && event.from !== 'Raised') {
    if (actor._tag !== 'Human') return wrongActor()
    if (parentOf(project, task.key) !== undefined || !budgetSpentNow(project, task, history, event.at)) return wrongMove()
    const { tokens, minutes } = event.input.value
    if (tokens._tag === 'Unlimited' && minutes._tag === 'Unlimited')
      return Result.fail(refuse('InvalidInput', Rationale.make('Add a positive token or minute amount to extend the budget.')))
    const problem = budgetAddProblem(runLimit(task, addedBudget(history, task.key)), event.input.value)
    if (problem !== undefined) return Result.fail(refuse('InvalidInput', problem))
    return task.work._tag === 'Parent'
      ? enterParent(before as Extract<TaskPhase, { _tag: 'Split' }>)
      : enterLeaf(before as Extract<TaskPhase, { _tag: 'Sent' | 'Working' }>)
  }
  if (event.move === 'stop') {
    if (event.input._tag === 'Budget') {
      // The executor rule: a spent Working task is asked to stop first; work never moves off a
      // live or paused session in the same move.
      if (actor._tag !== 'Human' || before._tag !== 'Working' || !budgetSpentNow(project, task, history, event.at)) return wrongMove()
      const { attempt } = before
      return enterLeaf({
        _tag: 'Requested', why: event.input.why,
        reason: { _tag: 'Budget', previous: before.previous, feedback: attempt.feedback },
        work: {
          _tag: 'Attempt', attempt: attempt.number, session: attempt.actor.key,
          operations: attempt.operations,
        },
      })
    }
    const sender = checkSender(project, task, actor, read, history.guidance, relayedMove(project, event.number, 'Drop') !== undefined)
    if (Result.isFailure(sender)) return Result.fail(sender.failure)
    if (before._tag !== 'Working') return wrongMove()
    // The staff is still working: the sender asks it to stop. The finding arrives with
    // the staff's own `stopped`; a crash before it leaves the drop unsettled.
    return enterLeaf({
      _tag: 'Requested', why: event.input.why, reason: { _tag: 'Drop' },
      work: {
        _tag: 'Attempt', attempt: before.attempt.number, session: before.attempt.actor.key,
        operations: before.attempt.operations,
      },
    })
  }
  if (event.move === 'drop' && event.from !== 'Raised') {
    const sender = checkSender(project, task, actor, read, history.guidance, relayedMove(project, event.number, 'Drop') !== undefined)
    if (Result.isFailure(sender)) return Result.fail(sender.failure)
    if (before._tag === 'Reviewing' && task.work._tag === 'Parent' && before.assignment._tag === 'Assigned') {
      // The parent's review child still holds the assignment: ask it to stop first, but
      // only while the collection is still current (the same guard a direct drop reads).
      if (taskDropDisposition(project, task, read) !== 'Request')
        return Result.fail(refuse('WrongMove', Rationale.make('The collected parts changed; read the current partition before dropping.')))
      return enterParent({
        _tag: 'Requested', why: event.input.why, reason: { _tag: 'Drop' },
        work: { _tag: 'Review', assignment: before.assignment },
      })
    }
    const found = 'found' in event.input ? event.input.found : { _tag: 'None' as const }
    const toDrop = attemptToDrop(project, task)
    if (toDrop !== undefined && found._tag === 'None') return missingFound(toDrop)
    if (taskDropDisposition(project, task, read) !== 'Immediate') return wrongMove()
    return drop(event.input.why, found)
  }
  if (event.move === 'stopped') {
    if (!session || before._tag !== 'Requested') return wrongMove()
    const { reason, work } = before
    if (session.key !== workSession(before)) return stale()
    if (work._tag === 'Attempt') {
      if (event.input._tag !== 'Work' || event.input.attempt !== work.attempt) return stale()
      if (event.input.found._tag === 'None') return missingFound(work.attempt)
    } else if (event.input._tag !== 'Review' || event.input.queuedIn !== work.assignment.queuedIn) {
      return stale()
    }
    if (reason._tag === 'Budget') {
      if (work._tag !== 'Attempt' || event.input._tag !== 'Work') return wrongMove()
      return enterLeaf({
        _tag: 'Raised', cause: { _tag: 'Budget', why: before.why }, found: event.input.found,
        attempt: { _tag: 'Attempted', number: work.attempt, operations: work.operations },
        retained: leafBudgetRetained({ previous: reason.previous, feedback: reason.feedback }),
        fix: { _tag: 'Unassessed' },
      })
    }
    const lastAttempt = work._tag === 'Attempt'
      ? { _tag: 'Attempted' as const, number: work.attempt, operations: work.operations }
      : { _tag: 'None' as const }
    // The stopped attempt had no report of its own: the finding arrives with this move.
    const phase = { _tag: 'Dropped', why: before.why, observed: { _tag: 'None' as const },
      found: event.input.found, lastAttempt } as const
    return task.work._tag === 'Parent' ? enterParent(phase) : enterLeaf(phase)
  }
  if (event.move === 'close') {
    if (actor._tag !== 'Human' || before._tag !== 'Requested' || before.reason._tag !== 'Drop' ||
        stopSession !== event.input.session || read !== project.read) return wrongMove()
    const ended = project.sessions.get(event.input.session)
    if (ended?._tag !== 'Ended' || ended.changedIn > read) return wrongMove()
    // The session ended before the staff confirmed: the drop records no finding (B13). The
    // work still names the started attempt, so the sender can settle it later.
    const lastAttempt = before.work._tag === 'Attempt'
      ? { _tag: 'Attempted' as const, number: before.work.attempt, operations: before.work.operations }
      : { _tag: 'None' as const }
    const phase = { _tag: 'Dropped', why: before.why, observed: { _tag: 'None' as const },
      found: { _tag: 'None' }, lastAttempt } as const
    return task.work._tag === 'Parent' ? enterParent(phase) : enterLeaf(phase)
  }
  if (event.from === 'Split' && event.move === 'next') {
    if (actor._tag !== 'Human') return wrongActor()
    return Result.flatMap(collectParts(project, task, read, [], history.guidance), (collection) => {
      if (event.input.results.some((reference) => !resolveResult(project, history, reference)))
        return Result.fail(refuse('InvalidEvidence', Rationale.make('Resolve each collected result to its exact Done event.')))
      if (JSON.stringify(collection.results) !== JSON.stringify(event.input.results)) return stale()
      const again = task.work._tag === 'Parent' && task.work.partition.parts.some(({ task: key }) => {
        const part = project.tasks.get(key)
        return part?.phase._tag === 'Done' && reusable(project, history, task, part) === 'ReviewAgain'
      })
      if (again) return Result.fail(refuse('Stale', Rationale.make('Review the later serial parts again after the earlier repair.')))
      const previous = completionBefore(history, task.key, number)
      const completed = previous && {
        result: previous.result, outcomes: previous.outcomes,
        accepted: previous.accepted, doneIn: previous.doneIn,
      }
      const sameCollection = previous?.result._tag === 'CollectedResults' &&
        JSON.stringify(previous.result.results) === JSON.stringify(collection.results)
      const plan = sameCollection && completed ? recheckPlan(project, history.guidance, task, completed) : undefined
      const latest = latestApplicable(project, history.guidance, task)
      const phase = {
        _tag: 'ReadyToReview' as const, result: { _tag: 'CollectedResults' as const, ...collection, reportedIn: number },
        basis: plan?.basis ?? { _tag: 'None' as const },
      }
      // The collected result settles the attempt the split inherited; later parts start fresh.
      return enterParent(phase,
        { ...(plan ? { direction: plan.direction, retryCount: RetryCount.make(0) }
          : latest ? { direction: latest } : {}) })
    })
  }
  if (event.move === 'split' || event.from === 'Split') {
    const sender = checkSender(project, task, actor, read, history.guidance, relayedMove(project, event.number, 'Split') !== undefined)
    if (Result.isFailure(sender)) return Result.fail(sender.failure)
    // A parent run that spent its budget leaves Split for the owner, keeping the attempt it
    // carried so addBudget can resume it (Raised.addBudget -> Split or Sent).
    if (event.move === 'raise') {
      if (before._tag !== 'Split') return wrongMove()
      if (event.actor._tag !== 'Human' || !budgetSpentNow(project, task, history, event.at)) return wrongMove()
      return enterParent({
        _tag: 'Raised', attempt: before.lastAttempt,
        cause: { _tag: 'Budget', why: event.input.why }, found: { _tag: 'None' },
        retained: parentBudgetRetained(project, history, task, before, event.number), fix: { _tag: 'Unassessed' },
      })
    }
    if (before._tag === 'Raised' && raisedReason(before) !== 'TooBig' && raisedReason(before) !== 'WrongTask') return wrongMove()
    const partition = event.input
    return Result.flatMap(validatePartition(project, task, partition, read, event.move, history.guidance,
      (key) => adoptedIn(history, 'Role', Name.make(String(key)))), (checked) => {
      const carried = checked.carried
      // A re-split replaces the run's item set: drop the carried keys of the old partition
      // before recording the new ones, so an item that is now changed work is not collected
      // twice (once as the old carry and once as the new part).
      const oldCarried = new Set(carriedKeys(project, task))
      const previous = task.work._tag === 'Parent'
        ? [...new Set([
          ...task.work.previous.filter((key) => !oldCarried.has(key)),
          ...task.work.partition.parts.filter(({ task }) =>
            !checked.partition.parts.some((part) => part.task === task)).map(({ task }) => task),
          ...carried,
        ])]
        : [...carried]
      // A settled earlier result needs no observation from the new parts; a started
      // attempt without one stays on the split so its parts inherit the duty.
      const source = before._tag === 'Sent' ? before.lastAttempt
        : before._tag === 'Raised' ? before.attempt
          : before._tag === 'Split' ? before.lastAttempt : { _tag: 'None' as const }
      const settledSource = source._tag === 'Attempted' && (
        before._tag === 'Sent' && before.previous._tag === 'Present' &&
          Number(before.previous.result.attempt.number) === Number(source.number) ||
        before._tag === 'Raised' && (
          before.cause._tag === 'Brief' && before.found._tag !== 'None' ||
          before.retained._tag === 'Retained' && before.retained.result._tag === 'Attempt' &&
            Number(before.retained.result.attempt.number) === Number(source.number)))
      return entered({
        work: { _tag: 'Parent', partition: partitionOf(changedPartition(checked)), previous, acceptedIn: number },
        phase: { _tag: 'Split', feedback: before._tag === 'Split' ? before.feedback : { _tag: 'None' },
          lastAttempt: settledSource ? { _tag: 'None' } : source },
      })
    })
  }
  switch (event.from) {
    case 'Requested': {
      // The holding session ended before it confirmed the Budget stop: the engine raises the
      // task for the owner, keeping the attempt and the result it carried.
      if (event.move !== 'raise' || actor._tag !== 'Human' || before._tag !== 'Requested' ||
          before.reason._tag !== 'Budget' || before.work._tag !== 'Attempt' || read !== project.read) return wrongMove()
      const { reason, work } = before
      const ended = project.sessions.get(work.session)
      if (ended?._tag !== 'Ended' || ended.changedIn > read) return wrongMove()
      return enterLeaf({
        _tag: 'Raised', cause: { _tag: 'Budget', why: before.why }, found: { _tag: 'None' },
        attempt: { _tag: 'Attempted', number: work.attempt, operations: work.operations },
        retained: leafBudgetRetained({ previous: reason.previous, feedback: reason.feedback }),
        fix: { _tag: 'Unassessed' },
      })
    }
    case 'Done': {
      if (actor._tag !== 'Human' || before._tag !== 'Done' || read !== project.read) return wrongMove()
      if (event.input._tag === 'Recheck') {
        // A Done parent whose direct part left Done can only wait and collect again.
        if (task.work._tag === 'Parent' && staleCollection(project, task) === 'Stale')
          return enterParent({ _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } })
        const completed = completedResultOf(task)
        const plan = completed && recheckPlan(project, history.guidance, task, completed)
        if (!completed || !plan) { return wrongMove() }
        const fields = { direction: plan.direction, retryCount: RetryCount.make(0) }
        if (task.work._tag === 'Parent') {
          if (completed.result._tag !== 'CollectedResults') return wrongMove()
          return enterParent({ _tag: 'ReadyToReview', result: completed.result, basis: plan.basis }, fields)
        }
        if (completed.result._tag !== 'Attempt') return wrongMove()
        return enterLeaf({ _tag: 'ReadyToReview', result: completed.result, basis: plan.basis }, fields)
      }
      const parent = parentOf(project, task.key)
      // A returned task joins the work queue as Sent for its role; it never resumes the
      // old session's attempt directly. Pickup starts the next attempt under the current
      // staff serving that role and checks capacity like any other start.
      const leave = (feedback: Of<typeof ReviewFeedback>) => {
        if (before.result._tag !== 'Attempt') return wrongMove()
        const fields = { ...(parent ? { direction: parent.direction } : {}) }
        return enterLeaf({ _tag: 'Sent', feedback,
          previous: { _tag: 'Present', result: before.result },
          lastAttempt: { _tag: 'Attempted', number: before.result.attempt.number,
            operations: before.result.attempt.operations } }, fields)
      }
      if (event.input._tag === 'Reuse') {
        const part = parent?.work._tag === 'Parent'
          ? parent.work.partition.parts.find(({ task: key }) => key === task.key) : undefined
        if (!parent || part?.order._tag !== 'Serial' ||
            !part.order.after.includes(event.input.repaired)) return wrongMove()
        const repaired = project.tasks.get(event.input.repaired)
        if (repaired?.phase._tag !== 'Done' || repaired.changedIn !== event.input.doneIn) return stale()
        if (parent.work._tag === 'Parent' && reusable(project, history, parent, task) !== 'ReviewAgain') return wrongMove()
        return before.result._tag === 'CollectedResults'
          ? enterParent({ _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } }, { direction: parent.direction })
          : leave({ _tag: 'None' })
      }
      if (event.input._tag === 'BrokenPromise') {
        const [promise] = event.input.promises
        if (!parent || !promise) return wrongMove()
        const feedback = { _tag: 'BrokenPromise', promises: event.input.promises } as const
        if (before.result._tag === 'CollectedResults')
          return enterParent({
            _tag: 'Split',
            feedback: { _tag: 'BrokenPromise', promises: event.input.promises },
            lastAttempt: { _tag: 'None' },
          }, { direction: parent.direction })
        return leave(feedback)
      }
      const fields = {
        retryCount: RetryCount.make(task.retryCount + 1),
        ...(parent ? { direction: parent.direction } : {}),
      }
      if (before.result._tag === 'CollectedResults')
        return enterParent({
          _tag: 'Split',
          feedback: { _tag: 'Review', result: before.result,
            breaks: [event.input.breaks[0]!, ...event.input.breaks.slice(1)] },
          lastAttempt: { _tag: 'None' },
        }, fields)
      const { attempt } = before.result
      const earlier = attempt.feedback._tag === 'Review' ? attempt.feedback.breaks : []
      const resumed = { _tag: 'Review', breaks: [event.input.breaks[0]!, ...event.input.breaks.slice(1), ...earlier] } as const
      // A returned task waits in Sent for the staff serving its role; the old session
      // does not resume directly, whatever its state (Live, Paused or Ended).
      return leave(resumed)
    }
    case 'Raised': {
      if (event.move === 'drop') {
        // Who may drop comes before what the drop must state: a wrong actor learns nothing.
        const sender = checkSender(project, task, actor, read, history.guidance, relayedMove(project, event.number, 'Drop') !== undefined)
        if (Result.isFailure(sender)) return Result.fail(sender.failure)
        const toDrop = attemptToDrop(project, task)
        if (toDrop !== undefined && event.input.found._tag === 'None') return missingFound(toDrop)
      }
      if (event.move === 'back') {
        const sender = checkSender(project, task, actor, read, history.guidance, relayedMove(project, event.number, 'Back') !== undefined)
        if (Result.isFailure(sender)) return Result.fail(sender.failure)
        if (before._tag !== 'Raised' || (raisedReason(before) !== 'TooBig' && raisedReason(before) !== 'WrongTask')) return wrongMove()
        return enterLeaf({ _tag: 'Sent', feedback: { _tag: 'None' }, previous: { _tag: 'None' },
          lastAttempt: before.cause._tag === 'Brief' && before.found._tag !== 'None'
            ? { _tag: 'None' } : before.attempt }, { summary: event.input.summary, brief: event.input.brief })
      }
      return applyRaisedMove(project, task, event, history, enterLeaf, enterParent)
    }
    case 'Sent': {
      if (before._tag !== event.from) { return wrongMove() }
      if (event.move === 'raise') {
        if (event.input._tag === 'Budget') {
          if (event.actor._tag !== 'Human' || !budgetSpentNow(project, task, history, event.at)) return wrongMove()
          return enterLeaf({
            _tag: 'Raised', attempt: before.lastAttempt,
            cause: { _tag: 'Budget', why: event.input.why }, found: { _tag: 'None' },
            retained: leafBudgetRetained({ previous: before.previous, feedback: before.feedback }),
            fix: { _tag: 'Unassessed' },
          })
        }
        const staff = staffOf(project, taskRole(task), history.guidance)
        if (!session || actor._tag !== 'Session') return retired()
        if (read < session.startedIn) return stale()
        if (!staff || staff.key !== session.staff) return wrongActor()
        // A brief raise states what an earlier started attempt left, exactly like a work
        // raise; the finding rides on the raise rather than on a separate observation move.
        const toObserve = attemptToObserve(project, task)
        if (toObserve !== undefined && event.input.found._tag === 'None') return missingFound(toObserve)
        return enterLeaf({
          _tag: 'Raised', attempt: before.lastAttempt,
          cause: { _tag: 'Brief', why: event.input.why },
          found: event.input.found, retained: { _tag: 'NoResult' }, fix: { _tag: 'Unassessed' },
        })
      }
      const staff = staffOf(project, taskRole(task), history.guidance)
      if (!session || actor._tag !== 'Session') return retired()
      if (read < session.startedIn) return stale()
      if (!staff || staff.key !== session.staff) return wrongActor()
      const { where, staffedIn: basis } = event.input
      if (basis !== staffedIn(project, history.guidance) || read < basis) return stale()
      const start = taskStart(project, task, read)
      if (start.admission !== 'Ready') return Result.fail(refuse('WrongMove', Rationale.make(
        start.admission === 'Contract' ? 'Wait for the parent’s accepted contract.'
          : 'Wait for the preceding part to finish and read the current partition.',
      )))
      const [waiting] = start.observation
      if (waiting !== undefined) {
        const prior = project.tasks.get(waiting)
        const attempt = prior && unsettledAttempt(prior)
        return Result.fail(refuse('WrongMove', Rationale.make(
          'Observe what ' + waiting + ' attempt ' + (attempt ?? 1) +
          ' left and report it before this part starts.')))
      }
      // A run's own settings gate its items: no start past its concurrency or its spent budget.
      const root = runRoot(project, task)
      const limit = runConcurrency(root)
      if (limit !== undefined && activeRunCount(project, root) >= limit)
        return Result.fail(refuse('NoCapacity', Rationale.make('The run reached its concurrency limit.')))
      const limitBudget = runLimit(root, addedBudget(history, root.key))
      const opened = runOpenedAt(history, root.key)
      const elapsedMs = opened === undefined ? 0 : Math.max(0, event.at.epochMilliseconds - opened.epochMilliseconds)
      if (limitBudget !== undefined &&
          budgetSpent(limitBudget, runSpentTokens(history, root.key), elapsedMs)._tag === 'Used')
        return Result.fail(refuse('WrongMove', Rationale.make(
          'The run budget is spent. Raise Budget for the owner to addBudget, take as is, or drop.')))
      if (where === 'Subagent' && subagentFull(project, staff)) return noChild()
      const next = before.lastAttempt._tag === 'None' ? 1 : before.lastAttempt.number + 1
      if (!Schema.is(AttemptNumber)(next)) return wrongMove()
      const latest = latestApplicable(project, history.guidance, task)
      // The attempt pins the project's accepted retry limit when it begins; a later acceptance
      // never moves it under this work.
      return enterLeaf({ _tag: 'Working', attempt: {
        number: next, actor, where, feedback: before.feedback,
        contract: contractFor(project, task, read), retryLimit: settingsOf(project, history.guidance).retryLimit,
        operations: [],
      }, previous: before.previous, lastAttempt: before.lastAttempt }, {
        ...(latest ? { direction: latest } : {}),
      })
    }
    case 'Working': {
      if (before._tag !== event.from) { return wrongMove() }
      const { attempt } = before
      if (event.move === 'raise') {
        if (actor._tag !== 'Session') return wrongActor()
        if (session?.key !== attempt.actor.key) return retired()
        if (event.input.attempt !== attempt.number) return stale()
        // A raise after an unsettled attempt states what it found; the finding rides on the
        // raise rather than on a separate observation move.
        const toObserve = attemptToObserve(project, task)
        if (toObserve !== undefined && event.input.found._tag === 'None') return missingFound(toObserve)
        const approved = project.phase._tag === 'Onboarding' ? [] : project.phase.artifacts
        const cited = [
          ...(event.input.found._tag === 'None' ? [] : event.input.found.evidence),
          ...event.input.evidence,
        ]
        const problem = artifactAdmissionProblem(task.direction.value, task.artifact, cited, approved, false)
        if (problem !== undefined) return Result.fail(refuse('InvalidInput', problem))
        return enterLeaf({
          _tag: 'Raised', attempt: { _tag: 'Attempted', number: attempt.number, operations: attempt.operations },
          cause: { _tag: 'Work', reason: event.input.reason,
            evidence: [event.input.evidence[0]!, ...event.input.evidence.slice(1)] },
          found: event.input.found, retained: { _tag: 'NoResult' }, fix: { _tag: 'Unassessed' },
        })
      }
      if (event.move === 'restart') {
        if (actor._tag !== 'Human') return wrongActor()
        const ended = project.sessions.get(event.input.session)
        if (attempt.actor.key !== event.input.session || ended?._tag !== 'Ended') return wrongMove()
        if (ended.changedIn > read) return stale()
        // A returned attempt keeps its reviewed result until the return itself crashes or
        // restarts. That result must not settle the unreported work, so drop it here and let
        // the Sent record owe the attempt.
        return enterLeaf({ _tag: 'Sent', feedback: attempt.feedback,
          previous: reviewReturn(before)._tag === 'Attempted' ? { _tag: 'None' } : before.previous,
          lastAttempt: { _tag: 'Attempted', number: attempt.number, operations: attempt.operations } })
      }
      if (actor._tag !== 'Session') return wrongActor()
      if (session?.key !== attempt.actor.key) return retired()
      if (event.move === 'track') {
        const tracked = trackOperation(attempt, event.input, earlierOperations(task))
        if (tracked === undefined) return Result.fail(refuse('InvalidEvidence', Rationale.make(
          'Track one status change: start NotStarted, run it, then Succeed or Fail with evidence; a retry names its failed operation.')))
        return enterLeaf({ ...before, attempt: tracked })
      }
      if (event.input.attempt !== attempt.number) return stale()
      // A report after an unsettled attempt states what it found; the finding rides on
      // the result rather than on a separate observation move.
      const toObserve = attemptToObserve(project, task)
      if (toObserve !== undefined && event.input.found._tag === 'None') return missingFound(toObserve)
      const latest = latestApplicable(project, history.guidance, task)
      const direction = (latest ?? task.direction).value
      const approved = project.phase._tag === 'Onboarding' ? [] : project.phase.artifacts
      const cited = event.input.found._tag === 'None' ? [] : event.input.found.evidence
      const problem = artifactAdmissionProblem(direction, task.artifact, cited, approved,
        event.input.files.length > 0)
      if (problem !== undefined) return Result.fail(refuse('InvalidInput', problem))
      if (runningOperation(attempt) !== undefined) return settleRunning()
      // A recorded Snapshot is evidence: it cites the same files and artifact a finding must,
      // so an unplaceable quote or an unapproved artifact is refused before it is stored.
      if (event.input.state._tag === 'Snapshot') {
        const { evidence } = event.input.state
        const artifactProblem = artifactAdmissionProblem(
          direction, task.artifact, [evidence], approved, false)
        const observed = evidence.observed
        const quoteProblem = observed._tag !== 'Quote' ? undefined
          : evidence.source._tag === 'Part'
            ? Rationale.make('Cite this task’s own observation, not a part result.')
            : !event.input.files.some((file) => quoteAt(file, observed) === 'Found')
              ? Rationale.make('Cite a passage in the reported files.')
              : undefined
        if (artifactProblem !== undefined || quoteProblem !== undefined)
          return Result.fail(refuse('InvalidEvidence', artifactProblem ?? quoteProblem!))
      }
      if (event.input.files.length > 0 && !event.input.files.some((file) =>
        (file.image._tag === 'Present' ? file.image.contents : file.image.previousContents).trim().length > 0))
        return Result.fail(refuse('InvalidEvidence', Rationale.make(
          'Report a file with citable work, or raise the work problem instead.')))
      return enterLeaf({
        _tag: 'ReadyToReview', basis: { _tag: 'None' },
        result: { _tag: 'Attempt', answer: event.input.answer, files: event.input.files, attempt, reportedIn: number,
          found: event.input.found, state: event.input.state },
      }, latest ? { direction: latest } : {})
    }
    case 'ReadyToReview': {
      if (before._tag !== event.from) { return wrongMove() }
      if (actor._tag !== 'Human') return wrongActor()
      if (event.move === 'recheck') {
        if (event.input._tag !== 'Recheck') return wrongMove()
        if (task.work._tag === 'Parent' && staleCollection(project, task) === 'Stale')
          return enterParent({ _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } })
        const old = before.basis._tag === 'Recheck' ? before.basis : undefined
        const plan = old && supersedePlan(project, history.guidance, task, old)
        const latest = plan ? plan.direction : latestApplicable(project, history.guidance, task)
        if (!plan && !latest) return wrongMove()
        const basis = plan ? plan.basis : { _tag: 'None' as const }
        if (task.work._tag === 'Parent') {
          if (before.result._tag !== 'CollectedResults') return wrongMove()
          return enterParent({ _tag: 'ReadyToReview', result: before.result, basis },
            { direction: latest!, retryCount: RetryCount.make(0) })
        }
        if (before.result._tag !== 'Attempt') return wrongMove()
        return enterLeaf({ _tag: 'ReadyToReview', result: before.result, basis },
          { direction: latest!, retryCount: RetryCount.make(0) })
      }
      if (before.result._tag === 'Attempt' && runningOperation(before.result.attempt) !== undefined)
        return settleRunning()
      const applicable = taskCommandRules(project, task).filter(({ verification }) => verification._tag === 'Command')
      const { outcomes } = event.input
      if (applicable.length !== outcomes.length || applicable.some((rule, index) =>
        JSON.stringify(rule) !== JSON.stringify(outcomes[index]?.criterion)))
        return Result.fail(refuse('InvalidEvidence', Rationale.make('Record one outcome for each pinned command rule in order.')))
      const { result } = before
      const reviewing = { _tag: 'Reviewing', outcomes, basis: before.basis, assignment: { _tag: 'Waiting', queuedIn: number } } as const
      return result._tag === 'Attempt' ? enterLeaf({ ...reviewing, result }) : enterParent({ ...reviewing, result })
    }
    case 'Reviewing': {
      if (before._tag !== event.from) { return wrongMove() }
      const { result } = before
      if (event.move === 'recheck') {
        if (event.input._tag !== 'Recheck') return wrongMove()
        if (actor._tag !== 'Human' || before.assignment._tag === 'Assigned') return wrongMove()
        if (task.work._tag === 'Parent' && staleCollection(project, task) === 'Stale')
          return enterParent({ _tag: 'Split', feedback: { _tag: 'None' }, lastAttempt: { _tag: 'None' } })
        const old = before.basis._tag === 'Recheck' ? before.basis : undefined
        const plan = old && supersedePlan(project, history.guidance, task, old)
        const latest = plan ? plan.direction : latestApplicable(project, history.guidance, task)
        if (!plan && !latest) return wrongMove()
        const basis = plan ? plan.basis : { _tag: 'None' as const }
        if (task.work._tag === 'Parent') {
          if (result._tag !== 'CollectedResults') return wrongMove()
          return enterParent({ _tag: 'ReadyToReview', result, basis },
            { direction: latest!, retryCount: RetryCount.make(0) })
        }
        if (result._tag !== 'Attempt') return wrongMove()
        return enterLeaf({ _tag: 'ReadyToReview', result, basis },
          { direction: latest!, retryCount: RetryCount.make(0) })
      }
      const assign = (assignment: Of<typeof ReviewAssignment>) => result._tag === 'Attempt'
        ? enterLeaf({ ...before, result, assignment })
        : enterParent({ ...before, result, assignment })
      if (event.move === 'release') {
        const { assignment } = before
        if (actor._tag !== 'Human') return wrongActor()
        const ended = project.sessions.get(event.input.session)
        if (assignment._tag !== 'Assigned' || assignment.actor.key !== event.input.session) return wrongMove()
        // An acceptance stops a superseded recheck's fresh child itself (the app confirms the
        // process stopped) and releases the review in the same append, so the staff session may
        // still be Live with its other work.
        const superseded = before.basis._tag === 'Recheck' && supersedePlan(project, history.guidance, task, before.basis)
        // A session's end releases its reviews. A stopped group head ends the whole group's
        // assignment: the remaining members return to the queue at the group's place (B19).
        // A confirmed stop drops its group head in the previous append; the head's own
        // stop releases the remaining members in this append (B19).
        const stoppedHead = [...project.tasks.values()].some((other) =>
          other.phase._tag === 'Dropped' && Number(other.changedIn) === Number(read))
        if (ended?._tag !== 'Ended' && !superseded) {
          if (!groupSuperseded(project, history, task) && !stoppedHead) return wrongMove()
        } else if (ended?._tag === 'Ended' && ended.changedIn > read) return stale()
        return assign({ _tag: 'Waiting', queuedIn: assignment.queuedIn })
      }
      if (event.move === 'assign') {
        const { staffedIn: basis } = event.input
        if (basis !== staffedIn(project, history.guidance) || read < basis) return stale()
        if (before.assignment._tag !== 'Waiting') return wrongMove()
        if (!session || actor._tag !== 'Session' || read < session.startedIn) return retired()
        const reviewer = taskReviewStaff(project, task, history.guidance)
        if (!reviewer || reviewer.key !== session.staff) return wrongActor()
        const hostedReview = staffOf(project, taskReviewer(task), history.guidance)?.subagents._tag === 'None'
        // The group's token comes from the dispatch batch, not from the projection a
        // single assign leaves behind. A member that is not part of such a batch is only
        // a lone hosted group of one.
        if (dispatch !== undefined) {
          if (!hostedReview) return wrongMove()
          if (hostGroupRunning(project, task) === 'Idle' &&
              subagentFull(project, reviewer)) return noChild()
          return assign({ _tag: 'Assigned', actor, queuedIn: dispatch })
        }
        if (hostedReview) {
          const group = hostTaskGroups(project).find(({ members }) => members.some(({ key }) => key === task.key))
          if (!group || group.head.key !== task.key || group.members.length !== 1 ||
              nextHostReview(project)?.key !== task.key)
            return Result.fail(refuse('WrongMove', Rationale.make('Wait for review in the host queue. The host opens the review.')))
        }
        if (subagentFull(project, reviewer)) return noChild()
        return assign({ _tag: 'Assigned', actor, queuedIn: before.assignment.queuedIn })
      }
      const { assignment } = before
      const submittedReason = 'reason' in event.input ? event.input.reason : undefined
      if (!('findings' in event.input)) return wrongMove()
      const { queuedIn, findings } = event.input
      const finishReview = (phase: Extract<TaskPhase, { _tag: 'Done' | 'Raised' | 'Working' | 'Split' | 'Sent' }>) => {
        if (phase._tag === 'Done' && phase.result._tag === 'Attempt' &&
            runningOperation(phase.result.attempt) !== undefined) return settleRunning()
        if (reviewMove(phase) !== event.move || (event.move === 'raise' && (phase._tag !== 'Raised' || raisedReason(phase) !== submittedReason)))
          return wrongMove()
        if (phase._tag === 'Working') {
          const { attempt } = phase
          const working = project.sessions.get(attempt.actor.key)
          const staff = working && (working._tag === 'Live' || working._tag === 'Paused')
            ? staffOfSession(project, working, history.guidance) : undefined
          if (!staff) return retired()
          if (attempt.where === 'Subagent' && session && staff.key !== session.staff &&
              subagentFull(project, staff)) return noChild()
          return enterLeaf({ ...phase, attempt: pinnedAttempt(project, task, attempt, read) },
            { retryCount: RetryCount.make(task.retryCount + 1) })
        }
        if (phase._tag === 'Sent') return enterLeaf(phase, { retryCount: RetryCount.make(task.retryCount + 1) })
        if (phase._tag === 'Split') return enterParent(phase, { retryCount: RetryCount.make(task.retryCount + 1) })
        if (phase._tag === 'Done') {
          const { result } = phase
          return result._tag === 'Attempt' ? enterLeaf({ ...phase, result }) : enterParent({ ...phase, result })
        }
        const { retained } = phase
        if (retained._tag !== 'Retained') return wrongMove()
        const { result } = retained
        return result._tag === 'Attempt'
          ? enterLeaf({ ...phase, retained: { ...retained, result } })
          : enterParent({ ...phase, retained: { ...retained, result } })
      }
      // A review is assigned to a staff session; the reviewer is always an AI staff role.
      if (assignment._tag !== 'Assigned' || queuedIn !== assignment.queuedIn) return retired()
      if (!session || read < session.startedIn || session.key !== assignment.actor.key) return retired()
      // The review reads the limit the work pinned when its attempt began.
      return Result.flatMap(reviewTask(project, task, before, findings, history), finishReview)
    }
  }
}
