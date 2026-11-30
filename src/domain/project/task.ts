import { hostRole } from './roles.ts'
import { Schema } from 'effect'
import { acceptedContract, ContractValue } from './contract.ts'
import { DirectionVersion, Fact, Rule, Standard } from './direction.ts'
import { CommandOutput, TaskEvidence, Lines, PartResult, outcomeOf } from './evidence.ts'
import { ReviewCriterion, TaskPromptOutcome, ReviewAssignment, reviewing } from './review.ts'
import { versionOf, type Version } from './version.ts'
import { Partition, parentOf, taskDepth } from './task-tree.ts'
import { Fix } from './fix.ts'
import { Question } from './question.ts'
import type { Project } from './records.ts'
import { Responsibility, staffOf } from './staff.ts'
import {
  AttemptNumber, ContractText, EventNumber, FileContents, FilePath, Goal, Name,
  QuestionKey, Rationale, ResultSummary, RetryCount, RoleKey, StoredActor, TaskKey, recordsByKey, type Of,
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
export const WorkResult = Schema.Struct({ attempt: AttemptNumber, summary: ResultSummary, files: WholeFiles })
export const CommandOutcome = outcomeOf({ rule: Rule, evidence: CommandOutput }).check(Schema.makeFilter((outcome) =>
  (outcome._tag === 'Holds') === (outcome.evidence.exit === 0) &&
  outcome.rule.verification._tag === 'Command' && outcome.rule.verification.text === outcome.evidence.command.text))
export type CommandOutcome = Of<typeof CommandOutcome>
export const CommandOutcomes = Schema.Array(CommandOutcome)

export const TaskOutcome = Schema.Union([CommandOutcome, TaskPromptOutcome])
export type TaskOutcome = Of<typeof TaskOutcome>
const BreakingOutcome = TaskOutcome.pipe(Schema.refine(
  (outcome): outcome is Extract<Of<typeof TaskOutcome>, { _tag: 'Breaks' }> => outcome._tag === 'Breaks',
))
export type BreakingOutcome = Of<typeof BreakingOutcome>
export const ReviewFeedback = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Review', { breaks: Schema.NonEmptyArray(BreakingOutcome) }),
  Schema.TaggedStruct('BrokenPromise', {
    text: ContractText,
    promises: Schema.NonEmptyArray(Schema.Struct({ text: ContractText, evidence: TaskEvidence })),
  }),
])
export const ContractPin = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { version: versionOf(ContractValue) }),
])
export const Attempt = Schema.Struct({
  number: AttemptNumber, actor: StoredActor.members[1], where: Schema.Literals(['Session', 'Subagent']), feedback: ReviewFeedback,
  contract: ContractPin,
})
export const CollectedResults = Schema.TaggedStruct('CollectedResults', {
  reportedIn: EventNumber, results: Schema.NonEmptyArray(PartResult), feedback: ReviewFeedback,
})
const AttemptResult = Schema.TaggedStruct('Attempt', { summary: ResultSummary, files: WholeFiles, reportedIn: EventNumber, attempt: Attempt })
export const PreviousResult = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { result: AttemptResult }),
])
export type PreviousResult = Of<typeof PreviousResult>
const SplitFeedback = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Review', { result: CollectedResults, breaks: Schema.NonEmptyArray(BreakingOutcome) }),
  Schema.TaggedStruct('BrokenPromise', {
    text: ContractText, evidence: Schema.NonEmptyArray(TaskEvidence),
    promises: Schema.NonEmptyArray(Schema.Struct({ text: ContractText, evidence: TaskEvidence })),
  }),
])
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
  Schema.TaggedStruct('Requested', { why: Rationale }),
  Schema.TaggedStruct('Stopped', { why: Rationale }),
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
    reason: RaiseReason, evidence: Schema.Array(TaskEvidence), fix: Fix,
    retained: Schema.Union([
      Schema.TaggedStruct('NoResult', {}),
      Schema.TaggedStruct('Retained', { result, outcomes: Schema.Array(TaskOutcome), feedback: ReviewFeedback }),
    ]),
    origin: Schema.Union([Schema.TaggedStruct('Work', {}), Schema.TaggedStruct('Brief', { why: Rationale })]),
  }).check(Schema.makeFilter(({ origin, reason, evidence }) =>
    origin._tag === 'Brief' ? reason === 'TooBig' && evidence.length === 0 : evidence.length > 0)),
  Schema.TaggedStruct('Dropped', { why: Rationale, observed: Schema.optional(PreviousResult) }),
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

export const taskDropNotice = ({ why }: Of<typeof DropRequest>, attempt?: Of<typeof AttemptNumber>) =>
  Rationale.make('The sender requested a drop. Observe what ' +
    (attempt === undefined ? 'this attempt' : 'attempt ' + attempt) +
    ' left and report it, or stop this assignment and confirm the stop. Reason: ' + why)


export type LeafTask = Of<typeof LeafTask>
export type ParentTask = Of<typeof ParentTask>
export type TaskState = Pick<LeafTask, 'work' | 'phase'> | Pick<ParentTask, 'work' | 'phase'>
export const isParentTask = (task: Task): task is ParentTask => task.work._tag === 'Parent'
export type WholeFile = Of<typeof WholeFile>

// A drop records the observation it reports by value. A drop from a phase that has a
// result carries that result; a drop that stopped first carries none, so a started
// task stays unsettled.
export const droppedObservation = (phase: TaskState['phase']): Of<typeof PreviousResult> => {
  const result = phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing' ? phase.result
    : phase._tag === 'Raised' && phase.retained._tag === 'Retained' ? phase.retained.result
    : phase._tag === 'Split' && phase.feedback._tag === 'Review' ? phase.feedback.result
    : undefined
  return result?._tag === 'Attempt' ? { _tag: 'Present', result } : { _tag: 'None' }
}

// UNSETTLED is read from the journal's own record: the task's last attempt began
// (lastAttempt) and the carried result is older than it (or absent). A later return
// keeps the earlier result by value, so its attempt number still identifies it.
// No agent marker decides it.
const settled = (previous: Of<typeof PreviousResult> | undefined, attempt: Of<typeof AttemptNumber>) =>
  previous?._tag === 'Present' && Number(previous.result.attempt.number) === Number(attempt)
export const unsettledAttempt = (task: Task): Of<typeof AttemptNumber> | undefined => {
  if (task.lastAttempt._tag !== 'Attempted') return undefined
  if (task.phase._tag === 'Sent')
    return settled(task.phase.previous, task.lastAttempt.number) ? undefined : task.lastAttempt.number
  if (task.phase._tag === 'Dropped')
    return settled(task.phase.observed, task.lastAttempt.number) ? undefined : task.lastAttempt.number
  return undefined
}

// A Serial Finished part waits while a predecessor it follows was started and dropped
// without a reported observation. The part may not do fresh work on an unknown effect.
export const observationWaits = (
  project: Project, task: Task,
): readonly { readonly task: Task; readonly attempt: Of<typeof AttemptNumber> }[] => {
  const parent = parentOf(project, task.key)
  if (parent?.work._tag !== 'Parent' || parent.phase._tag !== 'Split') return []
  const part = parent.work.partition.parts.find(({ task: key }) => key === task.key)
  if (part?.order._tag !== 'Serial' || part.order.needs !== 'Finished') return []
  return part.order.after.flatMap((key) => {
    const prior = project.tasks.get(key)
    const attempt = prior && unsettledAttempt(prior)
    return prior && attempt !== undefined ? [{ task: prior, attempt }] : []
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
// accepted contract (the current guidance), never from a part's historical execution pin.
const contractCriteria = (project: Project, task: Task) => {
  const accepted = acceptedContract(project, task.key)
  return accepted ? accepted.value.promises.map((promise, index) => ({
    _tag: 'Contract' as const,
    name: Name.make('Contract ' + accepted.number + ' promise ' + (index + 1)),
    text: promise,
  })) : []
}

export const taskReviewCriteria = (project: Project, task: Task) => {
  const depth = taskDepth(project, task)
  const rules = task.work._tag === 'Leaf' ? taskRules(task) : []
  const base = depth !== 1 && depth !== 2 ? taskRules(task)
    : depth === 1 ? [{ _tag: task.direction.value._tag, name: task.direction.value.name, text: task.direction.value.text }, ...rules]
      : [...taskStandards(task).filter((standard, index, all) =>
        all.findIndex((candidate) => Schema.toEquivalence(Standard)(candidate, standard)) === index), ...rules]
  const basis = task.phase._tag === 'ReadyToReview' || task.phase._tag === 'Reviewing' ? task.phase.basis : undefined
  const rechecked = basis?._tag === 'Recheck'
    ? basis.changed.filter((criterion) => criterion._tag === 'Contract')
    : []
  return task.work._tag === 'Parent'
    ? [...base, ...contractCriteria(project, task)] : [...base, ...rechecked]
}

export const taskPromptCriteria = (project: Project, task: Task) =>
  taskReviewCriteria(project, task).filter((item) => item._tag !== 'Rule' || item.verification._tag === 'Prompt')

// Command verification is a direct-executor duty. A parent's CollectedResults already pins the
// command outcomes its parts recorded, so a parent never runs commands itself.
export const taskCommandRules = (project: Project, task: Task) =>
  (task.work._tag === 'Parent' ? [] : taskReviewCriteria(project, task))
    .filter((criterion) => criterion._tag === 'Rule')

export const taskRole = (task: Task) => task.role

export const taskReviewStaff = (project: Project, task: Task) => {
  const reviewer = staffOf(project, task.reviewer)
  return reviewer?.subagents === 0 ? staffOf(project, hostRole(project).key) : reviewer
}
