import { hostRole } from './roles.ts'
import { Effect, Schema } from 'effect'
import { applicableContract, ContractValue } from './contract.ts'
import { DirectionVersion, Fact, Rule, Standard } from './direction.ts'
import { Evidence, Lines, PartResult, outcomeOf } from './evidence.ts'
import { ReviewCriterion, TaskPromptOutcome, ReviewAssignment, reviewing } from './review.ts'
import { versionOf, type Version } from './version.ts'
import { Partition, TASK_DEPTH_CAP, parentOf, taskDepth } from './task-tree.ts'
import { Fix } from './fix.ts'
import { Question } from './question.ts'
import type { Project } from './records.ts'
import { Responsibility, staffOf } from './staff.ts'
import {
  AttemptNumber, ContractText, EventNumber, FileContents, FilePath, Goal, Name,
  QuestionKey, Rationale, ResultSummary, RetryCount, RetryLimit, RoleKey, StoredActor, TaskKey, recordsByKey, type Of,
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
export const WorkResult = Schema.Struct({
  attempt: AttemptNumber, summary: ResultSummary,
  files: WholeFiles.pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  found: FoundField,
})
// One outcome shape for a command observation and a prompt judgment: the criterion names what
// was checked, and the evidence proves it. A command outcome is the Rule's own observation.
export const CommandOutcome = outcomeOf({ criterion: Rule, evidence: Evidence }).check(Schema.makeFilter((outcome) =>
  outcome.evidence._tag === 'CommandOutput' && outcome.evidence.source._tag === 'None' &&
  (outcome._tag === 'Holds') === (outcome.evidence.exit === 0) &&
  outcome.criterion.verification._tag === 'Command' &&
  outcome.criterion.verification.text === outcome.evidence.command.text))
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
export const ContractPin = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { version: versionOf(ContractValue) }),
])
// The retry limit this work started under. It is pinned when the attempt begins (or when a
// parent collects its parts), so an accepted settings change never moves it under running work.
export const Attempt = Schema.Struct({
  number: AttemptNumber, actor: StoredActor.members[1], where: Schema.Literals(['Session', 'Subagent']), feedback: ReviewFeedback,
  contract: ContractPin, retryLimit: RetryLimit,
})
export const CollectedResults = Schema.TaggedStruct('CollectedResults', {
  reportedIn: EventNumber, results: Schema.NonEmptyArray(PartResult), feedback: ReviewFeedback, retryLimit: RetryLimit,
})
export const SplitFeedback = Schema.Union([Schema.TaggedStruct('None', {}), Feedback({ result: CollectedResults }, 'Review')])
export type SplitFeedback = Of<typeof SplitFeedback>
const AttemptResult = Schema.TaggedStruct('Attempt', {
  summary: ResultSummary, files: WholeFiles, reportedIn: EventNumber, attempt: Attempt,
  found: FoundField,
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
export const RaiseReason = Schema.Literals(['Tries', 'Misses', 'NoRule', 'TooBig', 'WrongTask', 'Interference', 'ContractWrong', 'RejectedByHuman'])

const completion = { outcomes: Schema.Array(TaskOutcome), accepted: Acceptance }
export const CompletedResult = Schema.Struct({
  task: TaskKey, ...completion, doneIn: EventNumber, result: Schema.Union([AttemptResult, CollectedResults]),
})
export type CompletedResult = Of<typeof CompletedResult>

// A recheck keeps the immutable Done artifact and pins the changed guidance it
// must verify now. Unaffected outcomes stay available to the next review.
export const ReviewBasis = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Recheck', {
    result: CompletedResult,
    direction: DirectionVersion,
    changed: Schema.Array(ReviewCriterion),
    removed: Schema.Array(ReviewCriterion),
    unaffected: Schema.Array(TaskOutcome),
  }),
])
export type ReviewBasis = Of<typeof ReviewBasis>
export type RecheckBasis = Extract<ReviewBasis, { _tag: 'Recheck' }>

export const DropRequest = Schema.Union([
  Schema.TaggedStruct('Requested', { why: Rationale, found: FoundField }),
  Schema.TaggedStruct('Stopped', { why: Rationale, found: FoundField }),
])
const DropStatus = Schema.Union([Schema.TaggedStruct('None', {}), DropRequest])
const parentAssignment = Schema.Union([
  ReviewAssignment.members[0],
  ReviewAssignment.members[1].mapFields((fields) => ({ ...fields, drop: DropStatus })),
])

const resultPhases = <const S extends Schema.Constraint, const R extends Schema.Constraint>(result: S, review: R) => [
  Schema.TaggedStruct('ReadyToReview', { result, basis: ReviewBasis }),
  review,
  Schema.TaggedStruct('Done', { result, ...completion }),
  Schema.TaggedStruct('Raised', {
    reason: RaiseReason, evidence: Schema.Array(Evidence), fix: Fix, found: FoundField,
    retained: Schema.Union([
      Schema.TaggedStruct('NoResult', {}),
      Schema.TaggedStruct('Retained', { result, outcomes: Schema.Array(TaskOutcome), feedback: ReviewFeedback }),
    ]),
    origin: Schema.Union([Schema.TaggedStruct('Work', {}), Schema.TaggedStruct('Brief', { why: Rationale })]),
  }).check(Schema.makeFilter(({ origin, reason, evidence }) =>
    origin._tag === 'Brief' ? reason === 'TooBig' && evidence.length === 0 : evidence.length > 0)),
  Schema.TaggedStruct('Dropped', { why: Rationale, observed: PreviousResult, found: FoundField }),
] as const

const leaf = {
  work: Schema.TaggedStruct('Leaf', {}),
  phase: Schema.Union([
    Schema.TaggedStruct('Sent', { feedback: ReviewFeedback, previous: PreviousResult }),
    Schema.TaggedStruct('Working', { attempt: Attempt, previous: PreviousResult, drop: DropStatus }),
    ...resultPhases(AttemptResult, reviewing({ result: AttemptResult, outcomes: CommandOutcomes, basis: ReviewBasis })),
  ]),
}
const parent = {
  work: Schema.TaggedStruct('Parent', {
    partition: Partition, previous: Schema.Array(TaskKey), acceptedIn: EventNumber,
  }),
  phase: Schema.Union([Schema.TaggedStruct('Split', { feedback: SplitFeedback }), ...resultPhases(CollectedResults,
    Schema.TaggedStruct('Reviewing', {
      result: CollectedResults, outcomes: CommandOutcomes, basis: ReviewBasis, assignment: parentAssignment,
    }))]),
}

const taskFields = {
  key: TaskKey, name: Name, goal: Goal, role: RoleKey, reviewer: RoleKey,
  responsibility: versionOf(Responsibility), reviewerResponsibility: versionOf(Responsibility), direction: DirectionVersion,
  facts: Schema.Array(Fact),
  questions: recordsByKey(Question, QuestionKey),
  retryCount: RetryCount, automaticRetry: Schema.Literals(['Available', 'Used']), changedIn: EventNumber,
  lastAttempt: Schema.Union([
    Schema.TaggedStruct('None', {}),
    Schema.TaggedStruct('Attempted', { number: AttemptNumber }),
  ]),
}
const LeafTask = Schema.Struct({ ...taskFields, ...leaf })
const ParentTask = Schema.Struct({ ...taskFields, ...parent })
export const Task = Schema.Union([LeafTask, ParentTask])
export type Task = Of<typeof Task>
export type TaskPhase = Task['phase']

export const taskDropRequest = (task: Task) => {
  const { phase } = task
  const status = phase._tag === 'Working' ? phase.drop
    : phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' && 'drop' in phase.assignment
      ? phase.assignment.drop : undefined
  return status?._tag === 'Requested' || status?._tag === 'Stopped' ? status : undefined
}

export const taskDropNotice = ({ why }: Of<typeof DropRequest>) =>
  Rationale.make('The sender requested a drop. Stop this assignment and confirm the stop. Reason: ' + why)


export type LeafTask = Of<typeof LeafTask>
export type ParentTask = Of<typeof ParentTask>
export type TaskState = Pick<LeafTask, 'work' | 'phase'> | Pick<ParentTask, 'work' | 'phase'>

// The retry limit a review of this result must use: the value pinned when the work began.
export const reviewRetryLimit = (
  phase: Extract<TaskPhase, { _tag: 'ReadyToReview' | 'Reviewing' }>,
): Of<typeof RetryLimit> => phase.result._tag === 'Attempt' ? phase.result.attempt.retryLimit : phase.result.retryLimit
export const isParentTask = (task: Task): task is ParentTask => task.work._tag === 'Parent'
export type WholeFile = Of<typeof WholeFile>

// UNSETTLED is read from the journal's own record: the task's last attempt began
// (lastAttempt) and the carried result is older than it (or absent). A later return
// keeps the earlier result by value, so its attempt number still identifies it.
// No agent marker decides it. A started Dropped stays unsettled until an observation
// is reported: dropping after a result carries that result, dropping from work does not.
const settled = (previous: Of<typeof PreviousResult> | undefined, attempt: Of<typeof AttemptNumber>) =>
  previous?._tag === 'Present' && Number(previous.result.attempt.number) === Number(attempt)
export const unsettledAttempt = (task: Task): Of<typeof AttemptNumber> | undefined => {
  if (task.lastAttempt._tag !== 'Attempted') return undefined
  if (task.phase._tag === 'Sent')
    return settled(task.phase.previous, task.lastAttempt.number) ? undefined : task.lastAttempt.number
  if (task.phase._tag === 'Dropped')
    // A drop that reported what it found settles the started attempt on those facts.
    return task.phase.found._tag !== 'None' || settled(task.phase.observed, task.lastAttempt.number)
      ? undefined : task.lastAttempt.number
  return undefined
}

// A descendant of any split that kept a started attempt inherits that attempt's duty
// for its slice, at any depth inside the split tree. The nearest such ancestor names
// the attempt to report.
export type InheritedAttempt = Readonly<{ task: Task; attempt: Of<typeof AttemptNumber> }>
export const inheritedAttempt = (project: Project, task: Task): InheritedAttempt | undefined => {
  let node = parentOf(project, task.key)
  for (let level = 0; node && level <= TASK_DEPTH_CAP; level += 1) {
    if (node.phase._tag === 'Split' && node.lastAttempt._tag === 'Attempted')
      return { task: node, attempt: node.lastAttempt.number }
    node = parentOf(project, node.key)
  }
  return undefined
}

// The earlier attempt a result or raise must account for. A working attempt reports on
// the attempt it replaced; a settled earlier result needs no finding.
export const attemptToObserve = (project: Project, task: Task): Of<typeof AttemptNumber> | undefined => {
  const inherited = inheritedAttempt(project, task)?.attempt
  if (task.lastAttempt._tag !== 'Attempted') return inherited
  const attempt = task.lastAttempt.number
  const phase = task.phase
  if (phase._tag === 'Working') {
    const prior = Number(attempt) - 1
    return prior >= 1 && !settled(phase.previous, AttemptNumber.make(prior))
      ? AttemptNumber.make(prior) : inherited
  }
  if (phase._tag === 'Sent')
    return settled(phase.previous, attempt) ? inherited : attempt
  if (phase._tag === 'Raised')
    return phase.retained._tag === 'Retained' && phase.retained.result._tag === 'Attempt' &&
      Number(phase.retained.result.attempt.number) === Number(attempt) ? undefined : attempt
  if (phase._tag === 'Split') return attempt
  return inherited
}

// The started attempt a drop must account for. A working, ready or reviewing task began
// even when an earlier result settles it; a Raised task keeps the attempt it started, and a
// review that raised it may retain that result. Every such drop states what it found before
// it settles: no phase exempts a started task from the finding.
export const attemptToDrop = (project: Project, task: Task): Of<typeof AttemptNumber> | undefined => {
  if (task.phase._tag === 'Dropped') return undefined
  if ((task.phase._tag === 'Working' || task.phase._tag === 'ReadyToReview' ||
      task.phase._tag === 'Reviewing' || task.phase._tag === 'Raised') &&
      task.lastAttempt._tag === 'Attempted')
    return task.lastAttempt.number
  return attemptToObserve(project, task)
}

// A Serial Finished part waits while a predecessor it follows was started and dropped.
// It may not do fresh work on an unknown effect.
export const observationWaits = (
  project: Project, task: Task,
): readonly Of<typeof TaskKey>[] => {
  const parent = parentOf(project, task.key)
  if (parent?.work._tag !== 'Parent' || parent.phase._tag !== 'Split') return []
  const part = parent.work.partition.parts.find(({ task: key }) => key === task.key)
  if (part?.order._tag !== 'Serial' || part.order.needs !== 'Finished') return []
  return part.order.after.filter((key) => {
    const prior = project.tasks.get(key)
    return prior !== undefined && unsettledAttempt(prior) !== undefined
  })
}

export const activeWork = ({ phase }: Project) => {
  if (phase._tag !== 'Active') return null
  const { work } = phase
  return work._tag === 'NotStarted' ? null : { ...phase, work }
}

export const taskStandards = (task: Task): readonly Of<typeof Standard>[] =>
  task.direction.value.standards.filter(({ scope }) =>
    scope._tag === 'Everywhere' ||
    (scope.role === 'None' || scope.role === task.role) &&
    scope.facts.every((required) => task.facts.some((fact) => fact.name === required.name && fact.value === required.value)),
  )

export const taskRules = (task: Task): readonly Of<typeof Rule>[] => taskStandards(task).flatMap(({ rules }) => rules)

// The exact contract each current direct part started under. A part's result keeps
// its start basis, so a later contract version never rewrites an earlier review.
export type PinnedContract = Readonly<{ part: Task; contract: Version<ContractValue> }>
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
  return accepted ? accepted.value.promises.map((promise, index) => ({
    _tag: 'Contract' as const,
    name: Name.make('Contract ' + accepted.number + ' promise ' + (index + 1)),
    text: promise,
  })) : []
}

// The criteria the current guidance and contract ask for, without any open recheck's own
// to-check list: a newer acceptance compares against this, never against the list it replaces.
export const taskCriteria = (project: Project, task: Task) => {
  const depth = taskDepth(project, task)
  const rules = task.work._tag === 'Leaf' ? taskRules(task) : []
  const base = depth !== 1 && depth !== 2 ? taskRules(task)
    : depth === 1 ? [{ _tag: task.direction.value._tag, name: task.direction.value.name, text: task.direction.value.text }, ...rules]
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
  return accepted.value.promises.map((promise, index) => ({
    _tag: 'Contract' as const,
    name: Name.make('Contract ' + accepted.number + ' promise ' + (index + 1)),
    text: promise,
  }))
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

export const taskRole = (task: Task) => task.role

export const taskReviewStaff = (project: Project, task: Task) => {
  const reviewer = staffOf(project, task.reviewer)
  return reviewer?.subagents === 0 ? staffOf(project, hostRole(project).key) : reviewer
}
