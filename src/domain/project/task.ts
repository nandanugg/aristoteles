import { hostRole } from './roles.ts'
import { Effect, Schema } from 'effect'
import { Availability } from './budget.ts'
import { applicableContract, ContractPin, type AcceptedContract } from './contract.ts'
import { DirectionVersion, Label, Named, Rule, Run, Standard, taskReviewer, taskRole } from './direction.ts'
import { CommandEvidence, Evidence, Lines, PartResult, outcomeOf } from './evidence.ts'
import { ReviewCriterion, TaskPromptOutcome, ReviewAssignment, reviewing } from './review.ts'
import { itemVersionOf } from './version.ts'
import { Partition, TASK_DEPTH_CAP, parentOf, taskAdmission, taskDepth, taskMembership, type Admission } from './task-tree.ts'
import { Fix } from './fix.ts'
import { Question } from './question.ts'
import type { Project } from './records.ts'
import { Responsibility, staffOf } from './staff.ts'
import {
  AttemptNumber, Brief, ContractText, EventNumber, FileContents, FilePath, Name,
  QuestionKey, Rationale, ReadPosition, RetryCount, RetryLimit, RoleKey, ShortAnswer,
  StaffSessionKey, StoredActor, Summary, TaskKey, recordsByKey, type Of,
} from './values.ts'

export const WholeFile = Schema.Struct({
  path: FilePath,
  image: Schema.Union([
    Schema.TaggedStruct('Present', { contents: FileContents }),
    Schema.TaggedStruct('Deleted', { previousContents: FileContents }),
  ]),
  changed: Schema.Array(Lines),
}).check(Schema.makeFilter(({ image, changed }) => {
  const text = image._tag === 'Present' ? image.contents : image.previousContents
  const lineCount = text === '' ? 0 : text.split('\n').length - Number(text.endsWith('\n'))
  return changed.every(({ first, last }, index) => last <= lineCount &&
    (index === 0 || changed[index - 1]!.last < first))
}))
const WholeFiles = Schema.Array(WholeFile).check(
  Schema.makeFilter((files) => new Set(files.map(({ path }) => path)).size === files.length),
)
// What a later attempt found of an earlier unsettled attempt. The result, raise or
// drop that reports it carries the finding, so the next wait and the review can tell
// completed work from fresh work. Every finding carries what the attempt looked at:
// even NotStarted names the file or command observation that showed nothing happened.
// A finding with no observation evidence proves nothing and is refused.
const FoundEvidence = Schema.NonEmptyArray(Evidence)
export const Found = Schema.Union([
  Schema.TaggedStruct('Finished', { evidence: FoundEvidence }),
  Schema.TaggedStruct('NotStarted', { evidence: FoundEvidence }),
  Schema.TaggedStruct('Partly', { evidence: FoundEvidence }),
])
export type Found = Of<typeof Found>
// The finding is always present in the record; a result or drop without one reads None.
const FoundObservation = Schema.Union([Schema.TaggedStruct('None', {}), Found])
export const FoundField = FoundObservation.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: 'None' as const })))
// An item's state is recorded with its Done result. A fixed revision is a Revision of
// one ref (diffable); an item without a revision is a Snapshot of the evidence observed.
export const ItemState = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Revision', { ref: ShortAnswer }),
  Schema.TaggedStruct('Snapshot', { evidence: Evidence }),
])
export type ItemState = Of<typeof ItemState>
export const WorkResult = Schema.Struct({
  attempt: AttemptNumber,
  answer: ShortAnswer.pipe(Schema.annotate({ description: 'The short answer the staff gives its reviewer.' })),
  files: WholeFiles.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  found: FoundField,
  state: ItemState.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: 'None' as const }))),
})
// One outcome shape for a command observation and a prompt judgment: the criterion names what
// was checked, and the evidence proves it. A command outcome is the Rule's own observation.
export const CommandOutcome = outcomeOf({ criterion: Rule, evidence: CommandEvidence }).check(Schema.makeFilter((outcome) =>
  (outcome._tag === 'Holds') === (outcome.evidence.observed.exit === 0) &&
  outcome.criterion.verification._tag === 'Command' &&
  outcome.criterion.verification.text === outcome.evidence.observed.command.text))
export type CommandOutcome = Of<typeof CommandOutcome>
export const CommandOutcomes = Schema.Array(CommandOutcome)

export const TaskOutcome = Schema.Union([CommandOutcome, TaskPromptOutcome])
export type TaskOutcome = Of<typeof TaskOutcome>
export const outcomeCriterion = (outcome: TaskOutcome) => outcome.criterion
export const BreakingOutcome = TaskOutcome.pipe(Schema.refine(
  (outcome): outcome is Extract<Of<typeof TaskOutcome>, { _tag: 'Breaks' }> => outcome._tag === 'Breaks',
))
export type BreakingOutcome = Of<typeof BreakingOutcome>
// One broken-promise citation: the promise text and the evidence that it broke. The first
// citation names the promise a return highlights; the list keeps every citation.
export const PromiseCitation = Schema.Struct({ text: ContractText, evidence: Evidence })
export type PromiseCitation = Of<typeof PromiseCitation>
export const BrokenPromise = Schema.TaggedStruct('BrokenPromise', {
  promises: Schema.NonEmptyArray(PromiseCitation),
})
export type BrokenPromise = Of<typeof BrokenPromise>
// What a review hands back: the breaks of its Review, or the BrokenPromise it cites. The holder
// adds None when no review has run. ReturnReason reuses the same reasons with its Break tag.
export const Feedback = <Result extends Schema.Struct.Fields, Tag extends 'Review' | 'Break'>(
  result: Result, tag: Tag,
) => Schema.Union([
  Schema.TaggedStruct(tag, { ...result, breaks: Schema.NonEmptyArray(BreakingOutcome) }),
  BrokenPromise,
])
export const ReviewFeedback = Schema.Union([Schema.TaggedStruct('None', {}), Feedback({}, 'Review')])
export type ReviewFeedback = Of<typeof ReviewFeedback>
// A long-running external effect the agent reports: a publish, PR, deploy, or checker run.
// Every status change is its own `track` event, so the journal holds the whole sequence. A
// retry is a new operation whose `previous` names the failed operation it replaces.
export const OperationStatus = Schema.Union([
  Schema.TaggedStruct('NotStarted', {}),
  Schema.TaggedStruct('Running', {}),
  Schema.TaggedStruct('Succeeded', {}),
  Schema.TaggedStruct('Failed', { evidence: Schema.NonEmptyArray(Evidence) }),
])
export type OperationStatus = Of<typeof OperationStatus>
export const OperationPrevious = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { handle: Name }),
])
export type OperationPrevious = Of<typeof OperationPrevious>
export const Operation = Schema.Struct({
  kind: Name, handle: Name, status: OperationStatus,
  previous: OperationPrevious.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: 'None' as const }))),
})
export type Operation = Of<typeof Operation>
const Operations = Schema.Array(Operation).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))

// The retry limit this work started under. It is pinned when the attempt begins (or when a
// parent collects its parts), so an accepted settings change never moves it under running work.
export const Attempt = Schema.Struct({
  number: AttemptNumber, actor: StoredActor.members[1], where: Schema.Literals(['Session', 'Subagent']), feedback: ReviewFeedback,
  contract: ContractPin, retryLimit: RetryLimit, operations: Operations,
})
export const CollectedResults = Schema.TaggedStruct('CollectedResults', {
  reportedIn: EventNumber, results: Schema.NonEmptyArray(PartResult), feedback: ReviewFeedback, retryLimit: RetryLimit,
})
export const SplitFeedback = Schema.Union([Schema.TaggedStruct('None', {}), Feedback({ result: CollectedResults }, 'Review')])
export type SplitFeedback = Of<typeof SplitFeedback>
const AttemptResult = Schema.TaggedStruct('Attempt', {
  answer: ShortAnswer.pipe(Schema.annotate({ description: 'The short answer the staff gives its reviewer.' })),
  files: WholeFiles, reportedIn: EventNumber, attempt: Attempt,
  found: FoundField, state: ItemState.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: 'None' as const }))),
})
export const PreviousResult = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { result: AttemptResult }),
])
export type PreviousResult = Of<typeof PreviousResult>
const Acceptance = Schema.Union([
  Schema.TaggedStruct('Reviewed', {}),
  Schema.TaggedStruct('Owner', { why: Rationale }),
])
export const RaiseReason = Schema.Literals(['Tries', 'Misses', 'NoRule', 'TooBig', 'WrongTask', 'Interference', 'ContractWrong'])
// The attempt a task began and has not settled; `Attempted` names it for the next
// attempt's observation duty and keeps its operations while the next attempt starts.
export const LastAttempt = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Attempted', { number: AttemptNumber, operations: Operations }),
])
export type LastAttempt = Of<typeof LastAttempt>
// Why the task left the ordinary work line: the sender cut the brief (TooBig), or the staff
// found a problem in the work. The cause carries the reason and its evidence together, so
// the two cannot disagree.
export const RaisedCause = Schema.Union([
  Schema.TaggedStruct('Brief', { why: Rationale }),
  Schema.TaggedStruct('Work', { reason: RaiseReason, evidence: Schema.NonEmptyArray(Evidence) }),
  Schema.TaggedStruct('Budget', { why: Rationale }),
])
export type RaisedCause = Of<typeof RaisedCause>

const completion = { outcomes: Schema.Array(TaskOutcome), accepted: Acceptance }
export const CompletedResult = Schema.Struct({
  ...completion, doneIn: EventNumber, result: Schema.Union([AttemptResult, CollectedResults]),
})
export type CompletedResult = Of<typeof CompletedResult>

// A recheck pins the changed guidance it must verify now and keeps the Done outcomes that
// the next review filters against the current criteria; the result itself lives once on the
// phase, and unaffected outcomes are derived from these outcomes and the current criteria.
export const ReviewBasis = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Recheck', {
    outcomes: Schema.Array(TaskOutcome),
    doneIn: EventNumber,
    direction: DirectionVersion,
    changed: Schema.Array(ReviewCriterion),
    removed: Schema.Array(ReviewCriterion),
  }),
])
export type ReviewBasis = Of<typeof ReviewBasis>
export type RecheckBasis = Extract<ReviewBasis, { _tag: 'Recheck' }>

// A requested stop names the work it stops and why, so the staff's confirmation reaches the
// exact attempt or review assignment without probing a field. `found` arrives with the
// staff's `stopped`; a session that ends first leaves the drop unsettled (B13). A Budget
// stop keeps the attempt's carried result and feedback so the raised task can offer them.
const requestedAttempt = Schema.TaggedStruct('Attempt', {
  attempt: AttemptNumber, session: StaffSessionKey, operations: Operations,
})
const requestedReview = Schema.TaggedStruct('Review', { assignment: ReviewAssignment.members[1] })
export const Requested = Schema.Union([
  Schema.TaggedStruct('Requested', {
    why: Rationale,
    reason: Schema.TaggedStruct('Drop', {}),
    work: Schema.Union([requestedAttempt, requestedReview]),
  }),
  Schema.TaggedStruct('Requested', {
    why: Rationale,
    reason: Schema.TaggedStruct('Budget', { previous: PreviousResult, feedback: ReviewFeedback }),
    work: requestedAttempt,
  }),
])
export type Requested = Of<typeof Requested>

// The session that serves a requested stop: the attempt's own session or the review's.
export const workSession = (phase: Requested): Of<typeof StaffSessionKey> =>
  phase.work._tag === 'Attempt' ? phase.work.session : phase.work.assignment.actor.key

const resultPhases = <const S extends Schema.Constraint, const R extends Schema.Constraint>(result: S, review: R) => [
  Schema.TaggedStruct('ReadyToReview', { result, basis: ReviewBasis }),
  review,
  Schema.TaggedStruct('Done', { result, ...completion }),
  Schema.TaggedStruct('Raised', {
    attempt: LastAttempt, cause: RaisedCause, fix: Fix, found: FoundField,
    retained: Schema.Union([
      Schema.TaggedStruct('NoResult', {}),
      Schema.TaggedStruct('Retained', { result, outcomes: Schema.Array(TaskOutcome), feedback: ReviewFeedback }),
    ]),
  }),
  Schema.TaggedStruct('Dropped', { why: Rationale, observed: PreviousResult, found: FoundField, lastAttempt: LastAttempt }),
  Requested,
] as const

const leaf = {
  work: Schema.TaggedStruct('Leaf', {}),
  phase: Schema.Union([
    Schema.TaggedStruct('Sent', { feedback: ReviewFeedback, previous: PreviousResult, lastAttempt: LastAttempt }),
    Schema.TaggedStruct('Working', {
      attempt: Attempt, previous: PreviousResult,
      lastAttempt: LastAttempt.pipe(Schema.withDecodingDefaultKey(Effect.succeed({ _tag: 'None' as const }))),
    }),
    ...resultPhases(AttemptResult, reviewing({ result: AttemptResult, outcomes: CommandOutcomes, basis: ReviewBasis })),
  ]),
}
const parent = {
  work: Schema.TaggedStruct('Parent', {
    partition: Partition, previous: Schema.Array(TaskKey), acceptedIn: EventNumber,
  }).check(Schema.makeFilter(({ partition, previous }) => partition.parts.length > 0 || previous.length > 0)),
  phase: Schema.Union([Schema.TaggedStruct('Split', { feedback: SplitFeedback, lastAttempt: LastAttempt }), ...resultPhases(CollectedResults,
    Schema.TaggedStruct('Reviewing', {
      result: CollectedResults, outcomes: CommandOutcomes, basis: ReviewBasis, assignment: ReviewAssignment,
    }))]),
}

const taskFields = {
  key: TaskKey, name: Name, summary: Summary, brief: Brief, stage: Name,
  reviewer: RoleKey.pipe(Schema.annotate({ description: 'The role the sender chose to review this task.' })),
  responsibility: itemVersionOf(Responsibility), direction: DirectionVersion,
  // The chosen reviewer's responsibility version. A task's reviewer is always an AI staff role.
  reviewerResponsibility: itemVersionOf(Responsibility),
  labels: Schema.Array(Label).check(Schema.makeFilter((labels) =>
    new Set(labels.map(({ name }) => name)).size === labels.length))
    .pipe(Schema.annotate({ description: 'The task label values, one per name declared by its direction.' })),
  artifact: Schema.Union([Schema.TaggedStruct('None', {}), Named])
    .pipe(Schema.annotate({ description: 'The declared artifact this task works on, with its instance, or None.' })),
  run: Schema.Union([Schema.TaggedStruct('None', {}), Run])
    .pipe(Schema.annotate({ description: 'The run settings on a root task, or None.' })),
  questions: recordsByKey(Question, QuestionKey),
  retryCount: RetryCount,
  automaticRetry: Availability.pipe(Schema.annotate({ description: 'Whether the automatic retry is still available.' })),
  changedIn: EventNumber,
}
const LeafTask = Schema.Struct({ ...taskFields, ...leaf })
const ParentTask = Schema.Struct({ ...taskFields, ...parent })
export const Task = Schema.Union([LeafTask, ParentTask])
export type Task = Of<typeof Task>
export type TaskPhase = Task['phase']

export const taskDropRequest = (task: Task) =>
  task.phase._tag === 'Requested' ? task.phase : undefined

export const taskDropNotice = ({ why, reason }: Requested) =>
  reason._tag === 'Budget'
    ? Rationale.make('The run spent its budget. Confirm the stop before the owner raises the limit. Reason: ' + why)
    : Rationale.make('The sender requested a stop. Stop this assignment. Confirm the stop before dropping the task. Reason: ' + why)

export type LeafTask = Of<typeof LeafTask>
export type ParentTask = Of<typeof ParentTask>
export type TaskState = Pick<LeafTask, 'work' | 'phase'> | Pick<ParentTask, 'work' | 'phase'>
export type RaisedPhase = Extract<Task['phase'], { _tag: 'Raised' }>

// The everyday reason the brief or the work raised the task; a brief raise is always TooBig,
// and a Budget cause is read from the cause tag rather than a RaiseReason literal.
export const raisedReason = (phase: RaisedPhase): Of<typeof RaiseReason> | 'Budget' =>
  phase.cause._tag === 'Work' ? phase.cause.reason : phase.cause._tag === 'Budget' ? 'Budget' : 'TooBig'

// The retry limit a review of this result must use: the value pinned when the work began.
export const reviewRetryLimit = (
  phase: Extract<TaskPhase, { _tag: 'ReadyToReview' | 'Reviewing' }>,
): Of<typeof RetryLimit> => phase.result._tag === 'Attempt' ? phase.result.attempt.retryLimit : phase.result.retryLimit
export const isParentTask = (task: Task): task is ParentTask => task.work._tag === 'Parent'
export type WholeFile = Of<typeof WholeFile>

// UNSETTLED is read from the journal's own record: a queue entry or a dropped task holds
// the attempt that began and the carried result is older than it (or absent). A later
// return keeps the earlier result by value, so its attempt number still identifies it.
// No agent marker decides it. A started Dropped stays unsettled until an observation
// is reported: dropping after a result carries that result, dropping from work does not.
const settled = (previous: Of<typeof PreviousResult> | undefined, attempt: Of<typeof AttemptNumber>) =>
  previous?._tag === 'Present' && Number(previous.result.attempt.number) === Number(attempt)
export const unsettledAttempt = (task: Task): Of<typeof AttemptNumber> | undefined => {
  const { phase } = task
  if (phase._tag !== 'Sent' && phase._tag !== 'Dropped') return undefined
  if (phase.lastAttempt._tag !== 'Attempted') return undefined
  if (phase._tag === 'Sent')
    return settled(phase.previous, phase.lastAttempt.number) ? undefined : phase.lastAttempt.number
  // A drop that reported what it found settles the started attempt on those facts.
  return phase.found._tag !== 'None' || settled(phase.observed, phase.lastAttempt.number)
    ? undefined : phase.lastAttempt.number
}

// A descendant of any split that kept a started attempt inherits that attempt's duty
// for its slice, at any depth inside the split tree. The nearest such ancestor names
// the attempt to report.
export type InheritedAttempt = Readonly<{ task: Task; attempt: Of<typeof AttemptNumber> }>
export const inheritedAttempt = (project: Project, task: Task): InheritedAttempt | undefined => {
  let node = parentOf(project, task.key)
  for (let level = 0; node && level <= TASK_DEPTH_CAP; level += 1) {
    if (node.phase._tag === 'Split' && node.phase.lastAttempt._tag === 'Attempted')
      return { task: node, attempt: node.phase.lastAttempt.number }
    node = parentOf(project, node.key)
  }
  return undefined
}

// The one rule for an attempt the task's own record still holds as started and unreported.
// A carried result or a Brief raise's carried finding settles the attempt it names; when the
// record holds none, the nearest split ancestor's attempt is inherited until collected or
// dropped. A report and a drop read the same record; a working attempt differs only in the
// number it names, because a report accounts for the attempt it replaced while a drop
// accounts for the attempt it ends.
const recordAttempt = (project: Project, task: Task): Of<typeof AttemptNumber> | undefined => {
  const phase = task.phase
  const inherited = inheritedAttempt(project, task)?.attempt
  if (phase._tag === 'Sent')
    return phase.lastAttempt._tag === 'Attempted' && !settled(phase.previous, phase.lastAttempt.number)
      ? phase.lastAttempt.number : inherited
  if (phase._tag === 'Raised') {
    // A Brief or Budget raise's finding observes the started attempt the raise names, so it
    // settles that attempt. A Work raise's finding observes the attempt the raise replaced
    // (n-1), not the raised attempt (n), so it never settles the attempt the raised record holds.
    if ((phase.cause._tag === 'Brief' || phase.cause._tag === 'Budget') && phase.found._tag !== 'None') return undefined
    if (phase.attempt._tag !== 'Attempted') return inherited
    return phase.retained._tag === 'Retained' && phase.retained.result._tag === 'Attempt' &&
      Number(phase.retained.result.attempt.number) === Number(phase.attempt.number)
      ? inherited : phase.attempt.number
  }
  if (phase._tag === 'Split')
    return phase.lastAttempt._tag === 'Attempted' ? phase.lastAttempt.number : inherited
  return inherited
}

const carriedOperations = (task: Task): Of<typeof LastAttempt> | undefined => {
  const phase = task.phase
  if (phase._tag === 'Working') return phase.lastAttempt
  if (phase._tag === 'Sent' || phase._tag === 'Split') return phase.lastAttempt
  if (phase._tag === 'Raised') return phase.attempt
  return undefined
}

// The earlier attempt whose Running operations the next attempt's finding must settle. A
// reported result settles B13, but not a Running operation: the finding is owed until the
// operation is observed. B45 and B13 read the same record.
export const operationsToObserve = (task: Task): Of<typeof AttemptNumber> | undefined => {
  const phase = task.phase
  const current = phase._tag === 'Working' ? Number(phase.attempt.number)
    : phase._tag === 'Sent' && phase.lastAttempt._tag === 'Attempted' ? Number(phase.lastAttempt.number) + 1
      : Number.MAX_SAFE_INTEGER
  const last = carriedOperations(task)
  return last?._tag === 'Attempted' && last.operations.some(({ status }) => status._tag === 'Running') &&
    Number(last.number) < current ? last.number : undefined
}

// "This attempt came back from review" is the attempt's own review feedback plus the
// reviewed result it keeps as `previous`. No second flag is stored. A later attempt that
// merely carries the same feedback names an earlier attempt in `previous`, so a crash
// before its report still owes the observation.
export type WorkingPhase = Extract<Task['phase'], { _tag: 'Working' }>
export const reviewReturn = (phase: WorkingPhase): Of<typeof LastAttempt> =>
  phase.attempt.feedback._tag === 'Review' && phase.previous._tag === 'Present' &&
  Number(phase.previous.result.attempt.number) === Number(phase.attempt.number)
    ? { _tag: 'Attempted', number: phase.attempt.number, operations: phase.attempt.operations }
    : { _tag: 'None' }

// The earlier attempt a result or raise must account for.
export const attemptToObserve = (project: Project, task: Task): Of<typeof AttemptNumber> | undefined => {
  const phase = task.phase
  const operations = operationsToObserve(task)
  if (operations !== undefined) return operations
  if (phase._tag === 'Working') {
    // A review return keeps the reviewed result as `previous`: the attempt this one replaced
    // was already observed when it began, so the return does not reopen it. A later attempt
    // that carries the same feedback names a different attempt, so a crash before its report
    // still leaves that attempt to be observed.
    if (reviewReturn(phase)._tag !== 'Attempted') {
      const prior = Number(phase.attempt.number) - 1
      if (prior >= 1 && !settled(phase.previous, AttemptNumber.make(prior)))
        return AttemptNumber.make(prior)
    }
    return inheritedAttempt(project, task)?.attempt
  }
  return recordAttempt(project, task)
}

// A started attempt that must be reported when a drop settles it.
export const attemptToDrop = (project: Project, task: Task): Of<typeof AttemptNumber> | undefined => {
  const phase = task.phase
  if (phase._tag === 'Dropped') return undefined
  const operations = operationsToObserve(task)
  if (operations !== undefined) return operations
  if (phase._tag === 'Working') return phase.attempt.number
  if (phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing')
    return phase.result._tag === 'Attempt' ? phase.result.attempt.number : inheritedAttempt(project, task)?.attempt
  return recordAttempt(project, task)
}

// A Serial Finished part waits while a predecessor it follows was started and dropped.
// It may not do fresh work on an unknown effect. This is a start refusal after admission,
// not part of admission: an off-line part (Replaced) and a part admission still holds
// (Predecessor, unread) have no observation duty. Only a current part whose own admission
// is Ready can wait on an earlier attempt.
export const observationWaits = (
  project: Project, task: Task, read: Of<typeof ReadPosition> = project.read,
): readonly Of<typeof TaskKey>[] => {
  if (taskMembership(project, task) !== 'Current') return []
  const parent = parentOf(project, task.key)
  if (parent?.work._tag !== 'Parent' || parent.phase._tag !== 'Split') return []
  const part = parent.work.partition.parts.find(({ task: key }) => key === task.key)
  if (part?.order._tag !== 'Serial' || part.order.needs !== 'Finished') return []
  if (taskAdmission(project, task, read) !== 'Ready') return []
  return part.order.after.filter((key) => {
    const prior = project.tasks.get(key)
    return prior !== undefined && unsettledAttempt(prior) !== undefined
  })
}

// The one "may start" derivation: admission is the gate and the observation wait is a
// separate refusal after it. The engine's start guard, the due-step list and the wait
// words all read this, so no caller can combine the two facts differently.
export type TaskStart = Readonly<{
  readonly admission: Admission
  readonly observation: readonly Of<typeof TaskKey>[]
}>
export const taskStart = (project: Project, task: Task, read: Of<typeof ReadPosition> = project.read): TaskStart => ({
  admission: taskAdmission(project, task, read),
  observation: observationWaits(project, task, read),
})

export const activeWork = ({ phase }: Project) =>
  phase._tag === 'Started' ? phase : null

export const taskStandards = (task: Task): readonly Of<typeof Standard>[] =>
  task.direction.value.standards.filter(({ scope }) =>
    scope._tag === 'Everywhere' ||
    (scope.role._tag === 'Anyone' || scope.role.key === taskRole(task)) &&
    scope.labels.every((required) => task.labels.some((label) => Schema.toEquivalence(Label)(label, required))),
  )

export const taskRules = (task: Task): readonly Of<typeof Rule>[] => taskStandards(task).flatMap(({ rules }) => rules)

// The exact contract each current direct part started under. A part's result keeps
// its start basis, so a later contract version never rewrites an earlier review.
export type PinnedContract = Readonly<{
  part: Task
  contract: AcceptedContract
}>
export const pinnedContracts = (project: Project, task: Task): readonly PinnedContract[] => {
  if (task.work._tag !== 'Parent') return []
  const seen = new Set<number>()
  const found: PinnedContract[] = []
  for (const { task: key } of task.work.partition.parts) {
    const part = project.tasks.get(key)
    if (part?.phase._tag !== 'Done' || part.phase.result._tag !== 'Attempt') continue
    const pin = part.phase.result.attempt.contract
    if (pin._tag !== 'Present' || seen.has(Number(pin.version.acceptedIn))) continue
    seen.add(Number(pin.version.acceptedIn))
    found.push({ part, contract: pin.version })
  }
  return found
}

// A promise is one explicit review fact at the parent’s tier. The criteria come from the
// contract that still applies to the current partition, never from a stale basis or a part's
// historical execution pin.
const contractCriteria = (project: Project, task: Task) => {
  const accepted = applicableContract(project, task, project.read)
  return accepted ? accepted.value.promises.map((text) => ({ _tag: 'Contract' as const, text })) : []
}

// The criteria the current guidance and contract ask for, without any open recheck's own
// to-check list: a newer acceptance compares against this, never against the list it replaces.
export const taskCriteria = (project: Project, task: Task) => {
  const depth = taskDepth(project, task)
  const rules = task.work._tag === 'Leaf' ? taskRules(task) : []
  const base = depth !== 1 && depth !== 2 ? taskRules(task)
    : depth === 1 ? [{ _tag: task.direction.value._tag, name: task.direction.value.name, brief: task.direction.value.brief }, ...rules]
      : [...taskStandards(task).filter((standard, index, all) =>
        all.findIndex((candidate) => Schema.toEquivalence(Standard)(candidate, standard)) === index), ...rules]
  return task.work._tag === 'Parent' ? [...base, ...contractCriteria(project, task)] : base
}

// A part that started under an older accepted contract still verifies the promises the
// contract that still applies asks; its first review is the recheck the newer acceptance needs.
const pinnedPromises = (project: Project, task: Task) => {
  const phase = task.phase
  if (phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing') return []
  if (phase.basis._tag === 'Recheck' || phase.result._tag !== 'Attempt') return []
  const pin = phase.result.attempt.contract
  if (pin._tag !== 'Present') return []
  const parent = parentOf(project, task.key)
  const accepted = parent ? applicableContract(project, parent, project.read) : undefined
  if (!accepted || accepted.acceptedIn === pin.version.acceptedIn) return []
  return accepted.value.promises.map((text) => ({ _tag: 'Contract' as const, text }))
}

export const taskReviewCriteria = (project: Project, task: Task) => {
  const basis = task.phase._tag === 'ReadyToReview' || task.phase._tag === 'Reviewing' ? task.phase.basis : undefined
  const rechecked = basis?._tag === 'Recheck'
    ? basis.changed.filter((criterion) => criterion._tag === 'Contract')
    : []
  return task.work._tag === 'Parent' ? taskCriteria(project, task)
    : [...taskCriteria(project, task), ...rechecked, ...pinnedPromises(project, task)]
}

export const taskPromptCriteria = (project: Project, task: Task) =>
  taskReviewCriteria(project, task).filter((item) => item._tag !== 'Rule' || item.verification._tag === 'Prompt')

// Command verification is an observation duty at the tier that owns the result. A leaf
// observes its own workspace; a parent observes the collected whole. A part's captured
// outcome is that part's review moment, so a parent review runs its own rules again (B15).
export const taskCommandRules = (project: Project, task: Task) =>
  taskReviewCriteria(project, task).filter((criterion) => criterion._tag === 'Rule')

// The AI staff a review runs in.
export const taskReviewStaff = (
  project: Project, task: Task, guidance?: ReadonlyMap<Of<typeof Name>, import('./proposal.ts').ProposalValue>,
) => {
  const reviewer = staffOf(project, taskReviewer(task), guidance)
  return reviewer?.subagents._tag === 'None' ? staffOf(project, hostRole(project).key, guidance) : reviewer
}