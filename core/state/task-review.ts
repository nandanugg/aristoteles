import { Result } from 'effect'
import type { History } from './history.ts'
import {
  collectedReview, currentCollectedFiles, findCurrentQuote, findQuotedFile, namedPart, quoteAt,
  routeBack, reviewFiles,
} from './parent-review.ts'
import {
  Rationale, acceptedContract, brokenPromise, criterionContent, criterionOfOutcome, promptOutcomes, outcomeCriterion, refuse,
  reviewRetryLimit, sameObservation, taskPromptCriteria,
  type BreakingOutcome, type TaskEvidence, type Of, type TaskQuote, type WholeFile, type Refusal, type RaiseReason, type Project, type Task, type TaskPhase, type TaskReviewFacts, type ReviewFeedback,
} from '../schema/project.ts'
import { latestApplicable, supersedePlan } from './guidance-changes.ts'

const knownBreak = (outcome: BreakingOutcome, file: WholeFile | undefined) => {
  if (!('rule' in outcome) || file?.image._tag !== 'Present') return false
  const { rule, evidence } = outcome
  if (evidence._tag !== 'Quote') return false
  const { first, last } = evidence.lines
  return rule.knownBreaks.some((known) => known.file === evidence.file && known.text === evidence.text &&
    known.lines.first === first && known.lines.last === last) &&
    !file.changed.some((lines) => lines.first <= last && first <= lines.last)
}

type ReviewedPhase = Extract<TaskPhase, { _tag: 'Done' | 'Raised' | 'Working' | 'Split' | 'Sent' }>

export const reviewTask = (
  project: Project, task: Task, phase: Extract<TaskPhase, { _tag: 'Reviewing' }>, facts: TaskReviewFacts,
  history: History,
): Result.Result<ReviewedPhase, Refusal> => {
  const { result } = phase
  // The review uses the retry limit the work started under, never the project's current one.
  const limit = reviewRetryLimit(phase)
  const recheck = phase.basis._tag === 'Recheck' ? phase.basis : undefined
  // A newer accepted version invalidates the old basis; late facts are never merged.
  if (latestApplicable(project, task))
    return Result.fail(refuse('Stale', Rationale.make('The guidance changed after this review read the result.')))
  // A newer acceptance superseded this open recheck; its facts are stale, never merged.
  if (recheck && supersedePlan(project, task, recheck))
    return Result.fail(refuse('Stale', Rationale.make('The guidance changed after this review read the result.')))
  // A parent may not review a collection whose direct result has left Done.
  if (result._tag === 'CollectedResults') {
    for (const reference of result.results) {
      const part = project.tasks.get(reference.task)
      if (part?.phase._tag !== 'Done' || part.changedIn !== reference.doneIn)
        return Result.fail(refuse('Stale', Rationale.make('Review the current collected results.')))
    }
  }
  const prompts = taskPromptCriteria(project, task)
  const carried = recheck ? promptOutcomes(recheck.unaffected) : []
  // The recheck's unaffected outcomes are the proof for criteria that did not change; they may
  // cover a required prompt or stand beyond it. Only the supplied facts must match the prompts.
  const required = [...prompts]
  for (const outcome of carried) {
    const index = required.findIndex((prompt) =>
      JSON.stringify(criterionContent(criterionOfOutcome(outcome))) === JSON.stringify(criterionContent(prompt)))
    if (index >= 0) required.splice(index, 1)
  }
  const supplied = [...facts.outcomes]
  for (const prompt of required) {
    const index = supplied.findIndex((outcome) =>
      JSON.stringify(criterionContent(criterionOfOutcome(outcome))) === JSON.stringify(criterionContent(prompt)))
    if (index < 0) return Result.fail(refuse('InvalidEvidence', Rationale.make('Supply one outcome for each pinned prompt criterion.')))
    supplied.splice(index, 1)
  }
  if (supplied.length)
    return Result.fail(refuse('InvalidEvidence', Rationale.make('Supply only the pinned criteria at this task’s review tier.')))
  const collected = result._tag === 'CollectedResults' ? collectedReview(project, history, result) : Result.succeed([])
  if (Result.isFailure(collected)) return Result.fail(collected.failure)
  const current = result._tag === 'CollectedResults' ? currentCollectedFiles(project, history, result) : undefined
  if (current && Result.isFailure(current)) return Result.fail(current.failure)
  const sources = collected.success.flatMap(reviewFiles)
  // A break names a defective part, so it may cite that part's historical result. A holds
  // outcome claims the current whole, so it must cite the current composed image.
  const quotedFile = (evidence: Of<typeof TaskQuote>) => {
    if (result._tag === 'Attempt')
      return 'source' in evidence ? undefined : result.files.find((file) => quoteAt(file, evidence) === 'Found')
    return findQuotedFile(sources, evidence)?.file
  }
  const heldFile = (evidence: Of<typeof TaskQuote>) => {
    if (result._tag === 'Attempt') return quotedFile(evidence)
    return current ? findCurrentQuote(current.success, sources, evidence)?.file.file : quotedFile(evidence)
  }
  const supported = (evidence: Of<typeof TaskEvidence>, currentClaim: boolean) => evidence._tag === 'Quote'
    ? !!(currentClaim ? heldFile(evidence) : quotedFile(evidence))
    // A command observation is a receipt of its moment: only the capture this review took
    // counts. A parent's break or finding names the part it returns, which routes the return;
    // a claim that holds returns nothing, so it cites the parent's own capture without a name.
    // The bytes must be this review's own, never a part's older capture. A leaf cites the
    // observation its own review captured. The command text never proves bytes by itself.
    : evidence._tag === 'CommandOutput' &&
      phase.outcomes.some((outcome) => sameObservation(outcome.evidence, evidence) === 'Same') &&
      (result._tag === 'CollectedResults'
        ? currentClaim || ('source' in evidence && namedPart(collected.success, evidence) !== undefined)
        : !('source' in evidence))
  if (facts.outcomes.some((outcome) => !supported(outcome.evidence, outcome._tag === 'Holds')) ||
      facts.findings.some(({ evidence }) => !supported(evidence, false))) {
    return Result.fail(refuse('InvalidEvidence', Rationale.make('Cite a passage in the result or its captured command output.')))
  }

  const outcomes = [...phase.outcomes, ...carried, ...facts.outcomes]
  const [first, ...rest] = outcomes.filter((outcome): outcome is BreakingOutcome =>
    outcome._tag === 'Breaks' && !knownBreak(outcome, outcome.evidence._tag === 'Quote' ? quotedFile(outcome.evidence) : undefined))
  const retainedFeedback: Of<typeof ReviewFeedback> = first ? { _tag: 'Review', breaks: [first, ...rest] } : { _tag: 'None' }
  const raised = <R extends typeof result>(
    retained: R, reason: Of<typeof RaiseReason>, evidence: readonly Of<typeof TaskEvidence>[],
    feedback: Of<typeof ReviewFeedback> = retainedFeedback,
  ) => ({
    _tag: 'Raised',
    attempt: retained._tag === 'Attempt' ? { _tag: 'Attempted' as const, number: retained.attempt.number } : { _tag: 'None' as const },
    cause: { _tag: 'Work', reason, evidence: [evidence[0]!, ...evidence.slice(1)] }, fix: { _tag: 'Unassessed' },
    found: { _tag: 'None' },
    automaticRetry: retained._tag === 'Attempt' ? retained.attempt.automaticRetry : 'Available',
    retained: { _tag: 'Retained', result: retained, outcomes, feedback },
  } as const)
  const raise = (
    reason: Of<typeof RaiseReason>, evidence: readonly Of<typeof TaskEvidence>[],
    feedback: Of<typeof ReviewFeedback> = retainedFeedback,
  ) => Result.succeed(
    result._tag === 'Attempt' ? raised(result, reason, evidence, feedback) : raised(result, reason, evidence, feedback))
  const contractBreaks = facts.outcomes.filter((outcome) =>
    outcome._tag === 'Breaks' && 'criterion' in outcome && outcome.criterion._tag === 'Contract')
  const brokenPromises = contractBreaks.flatMap((outcome) =>
    'criterion' in outcome && outcome.criterion._tag === 'Contract'
      ? [{ text: outcome.criterion.text, evidence: outcome.evidence }] : [])
  const [firstPromise, ...otherPromises] = brokenPromises
  const [promiseBreak] = contractBreaks
  if (promiseBreak && 'criterion' in promiseBreak && promiseBreak.criterion._tag === 'Contract' && firstPromise)
    return raise('ContractWrong', contractBreaks.map(({ evidence }) => evidence),
      { _tag: 'BrokenPromise', text: promiseBreak.criterion.text,
        promises: [firstPromise, ...otherPromises] })
  const [finding, ...otherFindings] = facts.findings
  if (finding) {
    const contract = acceptedContract(project, task.key)
    const promised = facts.findings.flatMap((item) => {
      const text = brokenPromise(contract, item.text)
      return text === undefined ? [] : [{ text, evidence: item.evidence }]
    })
    const [broken, ...otherPromised] = promised
    if (broken) return raise('ContractWrong', [broken.evidence, ...otherFindings.map(({ evidence }) => evidence)],
      { _tag: 'BrokenPromise', text: broken.text, promises: [broken, ...otherPromised] })
    return raise('NoRule', [finding.evidence, ...otherFindings.map(({ evidence }) => evidence)])
  }
  if (!first) {
    const done = { _tag: 'Done', outcomes, accepted: { _tag: 'Reviewed' } } as const
    return Result.succeed(result._tag === 'Attempt' ? { ...done, result } : { ...done, result })
  }
  const feedback = result._tag === 'Attempt' ? result.attempt.feedback : result.feedback
  const earlierBreaks = recheck ? [] : feedback._tag === 'Review' ? feedback.breaks : []
  const [repeated, ...otherRepeated] = [first, ...rest].filter((now) =>
    earlierBreaks.some((was) => JSON.stringify(criterionContent(outcomeCriterion(was))) ===
      JSON.stringify(criterionContent(outcomeCriterion(now)))))
  if (repeated) return raise('Misses', [repeated.evidence, ...otherRepeated.map(({ evidence }) => evidence)])
  if (task.retryCount >= limit) return raise('Tries', [first.evidence, ...rest.map(({ evidence }) => evidence)])
  if (result._tag === 'CollectedResults') {
    const breaks = [first, ...rest] as const
    // A parent's own command capture belongs to this review, not to a part, so it has no
    // source to route a return. Raise it as the parent's own breach instead.
    if (breaks.some(({ evidence }) => evidence._tag === 'CommandOutput' && !('source' in evidence)))
      return raise('NoRule', breaks.map(({ evidence }) => evidence))
    return Result.map(routeBack(project, history, task, result, { _tag: 'Break', breaks }), () =>
      ({ _tag: 'Split', feedback: { _tag: 'Review', result, breaks }, lastAttempt: { _tag: 'None' } }))
  }
  const attempt = { ...result.attempt, feedback: { _tag: 'Review', breaks: [first, ...rest, ...earlierBreaks] } as const }
  // A live or paused executor keeps the same attempt and the routed breaks; a paused
  // one holds the work in progress until the reset. An ended or absent executor starts
  // a fresh attempt from Sent, which joins the work queue for the task's role.
  const session = project.sessions.get(result.attempt.actor.key)
  if (session?._tag !== 'Live' && session?._tag !== 'Paused') return Result.succeed({ _tag: 'Sent', feedback: attempt.feedback, previous: { _tag: 'Present', result },
    automaticRetry: attempt.automaticRetry, lastAttempt: { _tag: 'Attempted', number: attempt.number } })
  return Result.succeed({ _tag: 'Working', previous: { _tag: 'None' }, attempt })
}

export const reviewMove = (phase: ReviewedPhase) =>
  phase._tag === 'Done' ? 'next' : phase._tag === 'Working' || phase._tag === 'Split' || phase._tag === 'Sent' ? 'back' : 'raise'
