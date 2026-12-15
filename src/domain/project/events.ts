import { Effect, Schema } from 'effect'
import { ApprovedFiles } from './activation.ts'
import { PartDraft, PartitionDraft } from './task-tree.ts'
import { Assessment } from './fix.ts'
import { ContractSubject, ContractValue } from './contract.ts'
import { Direction } from './direction.ts'
import {
  FixKind, OnboardingKind, ProposalBasis, ProjectProposal, ProposalValue, roleProposal, settings,
} from './proposal.ts'
import { ReviewFacts, TaskReviewFacts, ReviewSubmission } from './review.ts'
import { line, protocol, Risk } from './lines.ts'
import { Attempt, CommandOutcomes, Feedback, FoundField, Operation, RaiseReason, WorkResult, type TaskPhase } from './task.ts'
import { PartResult, Evidence } from './evidence.ts'
import { Budget, Label, Named, Run } from './direction.ts'
import { Answer, AnswerKind, QuestionOwner, QuestionRecipient } from './question.ts'
import { Version, versionOf } from './version.ts'
import { actLine } from './act.ts'
import { Owner, Responsibility, Runner, Staff, StaffCheck, StaffingPlan, Subscription, Usage } from './staff.ts'
import {
  Address, AttemptNumber, Brief, EventNumber, Name, ProposalKey, QuestionKey, Markdown, Rationale, RoleKey, Summary, recordsByKey,
  RelayedActKey, StaffKey, StaffSessionKey, TaskKey, type Of,
} from './values.ts'

export const OpeningRole = Schema.Struct({
  key: RoleKey, name: Name, icon: Address.Web, responsibility: versionOf(Responsibility),
})
export const OpeningRoles = Schema.Struct({
  host: OpeningRole,
  pipeline: OpeningRole,
  work: recordsByKey(OpeningRole, RoleKey),
}).check(Schema.makeFilter(({ host, pipeline, work }) =>
  host.key !== pipeline.key && !work.has(host.key) && !work.has(pipeline.key)))
// Pre-trial submission inputs derive from the stored Staff schemas by omitting checks: the
// engine runs each new or changed staff member's trial and enriches the input with the passed
// checks before decoding against the stored schema. These inline shapes deliberately have no
// exported name; there is one vocabulary for the stored Staff record.
const { _tag: _staffTag, checks: _staffChecks, ...staffInputFields } = Staff.fields
const StaffInput = Schema.TaggedStruct('Staff', staffInputFields).check(Schema.makeFilter((staff) =>
  staff.subagents._tag === 'None' || staff.subagents.roles.every((role) => staff.roles.includes(role))))
const StaffingInput = Schema.TaggedStruct('Staffing', {
  staff: recordsByKey(StaffInput, StaffKey).check(Schema.makeFilter((staff) => staff.size > 0)),
  subscriptions: StaffingPlan.fields.subscriptions,
})
const ProjectProposalInput = Schema.Union([
  Direction, StaffingInput,
  Schema.TaggedStruct('Responsibility', { ...Responsibility.fields, role: RoleKey, icon: Address.Web }),
  roleProposal, settings,
])
const ProposalValueInput = Schema.Union([...ProjectProposalInput.members, ContractValue])
const configuration = Schema.Struct({ owner: Owner, roles: OpeningRoles, staff: Staff, subscription: Subscription,
  phase: Schema.Literals(['Onboarding', 'Active']).pipe(Schema.withDecodingDefaultKey(Effect.succeed('Onboarding'))) })
const configurationInput = Schema.Struct({ owner: Owner, roles: OpeningRoles, staff: StaffInput, subscription: Subscription,
  phase: Schema.Literals(['Onboarding', 'Active']).pipe(Schema.withDecodingDefaultKey(Effect.succeed('Onboarding'))) })
export const TaskDraft = Schema.Struct({
  name: Name, summary: Summary, brief: Brief, stage: Name,
  reviewer: RoleKey.pipe(Schema.annotate({ description: 'The role the sender chooses to review this task.' })),
  direction: Version,
  labels: Schema.Array(Label).check(Schema.makeFilter((labels) =>
    new Set(labels.map(({ name }) => name)).size === labels.length))
    .pipe(Schema.annotate({ description: 'The task label values, one per declared name.' })),
  artifact: Schema.Union([Schema.TaggedStruct('None', {}), Named])
    .pipe(Schema.annotate({ description: 'The declared artifact this task works on, with its instance, or None.' })),
  run: Schema.Union([Schema.TaggedStruct('None', {}), Run])
    .pipe(Schema.annotate({ description: 'The run settings on a root task, or None.' })),
})
export const TaskDraftWithPartition = Schema.Struct({
  ...TaskDraft.fields, partition: PartitionDraft,
})
const opening = Schema.Union([
  Schema.TaggedStruct('Brief', TaskDraft.fields),
  Schema.TaggedStruct('Partition', TaskDraftWithPartition.fields),
])
const openTask = Schema.Union([...opening.members, Schema.TaggedStruct('Part', PartDraft.fields)])
// A brief raise before work reports what an earlier started attempt left, exactly like a
// work raise: the finding rides on the raise beside the reason it gives. A Budget raise is
// the engine's own act: it carries its reason and no evidence. The tooBig submission keeps
// the external reason: TooBig field; the stored Brief raise carries only why and found.
const beforeWorkProblem = Schema.Struct({ why: Rationale, found: FoundField })
const tooBigProblem = Schema.Struct({ reason: Schema.Literal('TooBig'), ...beforeWorkProblem.fields })
const correction = Schema.Struct({ summary: Summary, brief: Brief, why: Rationale })
const empty = Schema.Record(Schema.String, Schema.Never)
const staffing = Schema.Struct({ staffedIn: EventNumber })
const session = Schema.Struct({ session: StaffSessionKey })
// The observation names the phase the session is observed in. A Paused or Ended observation
// carries the provider's measured usage; a Live observation (a resume) has none.
const observation = Schema.Struct({
  observed: Schema.Union([
    Schema.TaggedStruct('Paused', { usage: Usage }),
    Schema.TaggedStruct('Ended', { usage: Usage }),
  ]),
})
const resumption = Schema.Struct({
  observed: Schema.Union([
    Schema.TaggedStruct('Live', {}),
    Schema.TaggedStruct('Ended', { usage: Usage }),
  ]),
})
// A manual report corrects the measured usage of a paused or ended session; it never moves
// the session or stops its process. A check records one of the five ruled staff facts on a
// live or paused session and never moves it.
const reported = Schema.Struct({ usage: Usage })
const checked = Schema.Struct({ check: StaffCheck })
const acceptedProposal = Schema.Union([
  Schema.TaggedStruct('Proposal', { proposal: ProposalKey }),
  Schema.TaggedStruct('Version', { version: Version }),
])
const why = Schema.Struct({ why: Rationale })
// Dropping a started task reports what its attempt left with the observation evidence
// that proves it; that finding settles it.
const taskDrop = Schema.Struct({ why: Rationale, found: FoundField })
export const activationFiles = Schema.Struct({
  files: ApprovedFiles,
})
// A project proposal names the project or the task it fixes; a contract proposal names
// its parent. Each subject arm is paired with its allowed value type in one disjoint union.
const proposalOpening = Schema.Union([
  Schema.Struct({ subject: OnboardingKind, previous: ProposalBasis, value: ProjectProposal }),
  Schema.Struct({ subject: ContractSubject, previous: ProposalBasis, value: ContractValue }),
])
const proposalOpeningInput = Schema.Union([
  Schema.Struct({ subject: OnboardingKind, previous: ProposalBasis, value: ProjectProposalInput }),
  Schema.Struct({ subject: ContractSubject, previous: ProposalBasis, value: ContractValue }),
])
const DraftRisk = Schema.Union([Risk, Schema.TaggedStruct('None', {})])
const firstFixProposal = Schema.Struct({ subject: FixKind, value: ProjectProposal, risk: DraftRisk })
const firstFixProposalInput = Schema.Struct({ subject: FixKind, value: ProjectProposalInput, risk: DraftRisk })
const firstContractProposal = Schema.Struct({ subject: ContractSubject, value: ContractValue, risk: DraftRisk })
const firstProposal = Schema.Union([firstFixProposal, firstContractProposal])
const firstProposalInput = Schema.Union([firstFixProposalInput, firstContractProposal])
// A draft's submit may replace its judged risk; a non-Fix draft carries None.
const proposalDraft = Schema.Struct({ value: ProposalValue, risk: DraftRisk })
const proposalDraftInput = Schema.Struct({ value: ProposalValueInput, risk: DraftRisk })
const fixProposal = Schema.Struct({ proposal: ProposalKey })
const reviewRelease = Schema.Union([
  Schema.TaggedStruct('SessionEnded', session.fields),
  Schema.TaggedStruct('ReviewStopped', { queuedIn: EventNumber }),
])
const reviewFacts = Schema.Struct({ facts: ReviewFacts })
const proposalReviewReport = Schema.Struct({ ...reviewFacts.fields, queuedIn: EventNumber })
// A raise after an unsettled attempt carries the finding and its observation evidence
// beside the ordinary evidence for the problem. The engine's Budget raise is its own tag:
// it carries the reason why and nothing else.
const workProblem = Schema.Struct({
  attempt: AttemptNumber,
  reason: Schema.Literals(['TooBig', 'WrongTask', 'Interference']),
  evidence: Schema.NonEmptyArray(Evidence),
  found: FoundField,
})
const budgetProblem = Schema.TaggedStruct('Budget', { why: Rationale })
// Extending a run's budget is the owner's act on a Budget raise: each dimension is
// Unlimited (unchanged) or Limited with max >= 1, and at least one dimension is Limited.
export const addBudgetInput = Schema.Struct({ value: Budget })
const stopped = Schema.Union([
  Schema.TaggedStruct('Work', { attempt: AttemptNumber, found: FoundField }),
  Schema.TaggedStruct('Review', { queuedIn: EventNumber, found: FoundField }),
])
const taskReviewReport = Schema.Struct({
  facts: TaskReviewFacts, queuedIn: EventNumber,
})
const recheck = Schema.TaggedStruct('Recheck', {})
const reviewReport = Schema.TaggedStruct('Review', taskReviewReport.fields)
const reviewRaise = Schema.TaggedStruct('Review', { ...taskReviewReport.fields, reason: RaiseReason })
// Done -> back carries why. One move, one act: the return's own event states the
// breaks, the repaired predecessor or the broken promises it hands to the part.
export const ReturnReason = Schema.Union([
  Feedback({}, 'Break'),
  Schema.TaggedStruct('Reuse', { repaired: TaskKey, doneIn: EventNumber }),
  recheck,
])
export type ReturnReason = Of<typeof ReturnReason>
const doneBack = ReturnReason

export const projectLine = line({
  null: { from: Schema.Null, owes: 'Owner', moves: { open: { to: ['Onboarding', 'Active'], input: configuration, submission: { move: 'open', input: configurationInput } } } },
  Onboarding: { from: Schema.Literal('Onboarding'), owes: 'Owner', moves: {
    next: { to: ['Activating'], input: activationFiles, submission: { move: 'next', input: activationFiles } },
    apply: { to: ['Onboarding'], input: acceptedProposal, owes: 'Engine' },
  } },
  Activating: { from: Schema.Literal('Activating'), owes: 'Engine', moves: {
    next: { to: ['Active'], input: session },
    back: { to: ['RollingBack'], input: why },
    apply: { to: ['Activating'], input: acceptedProposal },
  } },
  RollingBack: { from: Schema.Literal('RollingBack'), owes: 'Engine', moves: {
    back: { to: ['Onboarding'], input: empty },
    apply: { to: ['RollingBack'], input: acceptedProposal },
  } },
  Active: { from: Schema.Literal('Active'), owes: 'None', moves: {
    apply: { to: ['Active'], input: acceptedProposal, owes: 'Engine' },
    start: { to: ['Started'], input: empty, owes: 'Owner', submission: { move: 'start', input: empty } },
  } },
  Started: { from: Schema.Literal('Started'), owes: 'None', moves: {
    apply: { to: ['Started'], input: acceptedProposal, owes: 'Engine' },
  } },
})
export const taskLine = line({
  null: { from: Schema.Null, owes: 'Host', moves: {
    open: { to: ['Sent', 'Split'], input: openTask, submission: { move: 'open', input: opening } },
  } },
  Sent: { from: Schema.Literal('Sent'), owes: 'Assignee', moves: {
    next: { to: ['Working'], input: Schema.Struct({ ...staffing.fields, where: Attempt.fields.where }),
      submission: { move: 'next', input: empty } },
    split: { to: ['Split'], input: PartitionDraft, owes: 'Sender', submission: { move: 'split', input: PartitionDraft } },
    drop: { to: ['Dropped'], input: taskDrop, owes: 'Sender' },
    addBudget: { to: ['Sent'], input: addBudgetInput, owes: 'Owner',
      submission: { move: 'addBudget', input: addBudgetInput } },
    raise: { to: ['Raised'], input: Schema.Union([Schema.TaggedStruct('Brief', beforeWorkProblem.fields), budgetProblem]),
      submission: { move: 'tooBig', input: tooBigProblem } },
  } },
  Working: { from: Schema.Literal('Working'), owes: 'Assignee', moves: {
    next: { to: ['ReadyToReview'], input: WorkResult, submission: { move: 'next', input: WorkResult } },
    track: { to: ['Working'], input: Operation, submission: { move: 'track', input: Operation } },
    restart: { to: ['Sent'], input: session, owes: 'Engine' },
    stop: { to: ['Requested'], input: Schema.Union([Schema.TaggedStruct('Drop', { why: Rationale }), budgetProblem]),
      owes: new Map([['Drop', 'Sender'], ['Budget', 'Engine']] as const) },
    addBudget: { to: ['Working'], input: addBudgetInput, owes: 'Owner',
      submission: { move: 'addBudget', input: addBudgetInput } },
    raise: { to: ['Raised'], input: workProblem, submission: { move: 'raise', input: workProblem } },
  } },
  ReadyToReview: { from: Schema.Literal('ReadyToReview'), owes: 'Engine', moves: {
    next: { to: ['Reviewing'], input: Schema.Struct({ outcomes: CommandOutcomes }) },
    recheck: { to: ['Split', 'ReadyToReview'], input: recheck, owes: 'Engine' },
    drop: { to: ['Dropped'], input: taskDrop, owes: 'Sender' },
  } },
  Reviewing: { from: Schema.Literal('Reviewing'), owes: 'Reviewer', moves: {
    assign: { to: ['Reviewing'], input: staffing, owes: 'Engine' },
    release: { to: ['Reviewing'], input: session, owes: 'Engine' },
    drop: { to: ['Requested', 'Dropped'], input: taskDrop, owes: 'Sender' },
    next: { to: ['Done'], input: taskReviewReport,
      submission: { move: 'review', input: ReviewSubmission } },
    // The reviewer's own return keeps the review facts; a newer basis is the engine's
    // recheck, the same move ReadyToReview takes.
    back: { to: ['Working', 'Split', 'Sent'], input: reviewReport },
    recheck: { to: ['Split', 'ReadyToReview'], input: recheck, owes: 'Engine' },
    raise: { to: ['Raised'], input: reviewRaise },
  } },
  Done: { from: Schema.Literal('Done'), owes: 'None', moves: {
    back: { to: ['Sent', 'Split', 'ReadyToReview'], input: doneBack, owes: 'Engine' },
  } },
  Split: { from: Schema.Literal('Split'), owes: 'Sender', moves: {
    drop: { to: ['Dropped'], input: taskDrop },
    next: { to: ['ReadyToReview'], input: Schema.Struct({ results: Schema.NonEmptyArray(PartResult) }), owes: 'Engine' },
    split: { to: ['Split'], input: PartitionDraft },
    joinParts: { to: ['Split'], input: PartitionDraft, submission: { move: 'joinParts', input: PartitionDraft } },
    redistribute: { to: ['Split'], input: PartitionDraft, submission: { move: 'redistribute', input: PartitionDraft } },
    addBudget: { to: ['Split'], input: addBudgetInput, owes: 'Owner',
      submission: { move: 'addBudget', input: addBudgetInput } },
    // A parent run that has spent its budget raises for the owner to raise the limit.
    raise: { to: ['Raised'], input: budgetProblem, owes: 'Engine' },
  } },
  Raised: { from: Schema.Literal('Raised'), owes: 'None', moves: {
    split: { to: ['Split'], input: PartitionDraft, owes: 'Sender' },
    back: { to: ['Sent'], input: correction, owes: 'Sender', submission: { move: 'back', input: correction } },
    assess: { to: ['Raised'], input: Assessment, owes: 'Pipeline', submission: { move: 'assess', input: Assessment } },
    tryAgain: { to: ['Sent'], input: empty, owes: 'Pipeline', submission: { move: 'tryAgain', input: empty } },
    applyFix: { to: ['Sent', 'ReadyToReview', 'Split'], input: fixProposal, owes: 'Engine' },
    addBudget: { to: ['Sent', 'Split'], input: addBudgetInput, owes: 'Owner',
      submission: { move: 'addBudget', input: addBudgetInput } },
    takeAsIs: { to: ['Done'], input: why, owes: 'Owner', submission: { move: 'takeAsIs', input: why } },
    drop: { to: ['Dropped'], input: taskDrop, owes: 'Sender', submission: { move: 'drop', input: taskDrop } },
  } },
  // The stop's duty is the staff whose session runs `work`; the fold checks that session.
  // The phase itself names no default party: stopped is Staff, close and raise are Engine.
  Requested: { from: Schema.Literal('Requested'), owes: 'None', moves: {
    stopped: { to: ['Dropped', 'Raised'], input: stopped, owes: 'Staff',
      submission: { move: 'stopped', input: stopped } },
    close: { to: ['Dropped'], input: session, owes: 'Engine' },
    raise: { to: ['Raised'], input: budgetProblem, owes: 'Engine' },
  } },
  // A dropped task whose attempt was never settled still owes its sender the finding. The
  // sender reports it with the same observation evidence a drop requires.
  Dropped: { from: Schema.Literal('Dropped'), owes: 'None', moves: {
    drop: { to: ['Dropped'], input: taskDrop, owes: 'Sender',
      submission: { move: 'drop', input: taskDrop } },
  } },
}) satisfies Readonly<Record<TaskPhase['_tag'], object>>
export const sessionLine = line({
  null: { from: Schema.Null, owes: 'Engine', moves: { open: {
    to: ['Starting'], input: Schema.Struct({ staff: StaffKey, staffedIn: EventNumber }),
  } } },
  Starting: { from: Schema.Literal('Starting'), owes: 'Engine', moves: {
    next: { to: ['Live'], input: Schema.Struct({ address: Runner }) },
    cancel: { to: ['Ended'], input: empty },
  } },
  Live: { from: Schema.Literal('Live'), owes: 'Engine', moves: {
    next: { to: ['Paused', 'Ended'], input: observation },
    check: { to: ['Live'], input: checked, owes: 'Engine' },
  } },
  Paused: { from: Schema.Literal('Paused'), owes: 'Engine', moves: {
    next: { to: ['Live', 'Ended'], input: resumption },
    check: { to: ['Paused'], input: checked, owes: 'Engine' },
    report: { to: ['Paused'], input: reported, owes: 'Owner' },
  } },
  Ended: { from: Schema.Literal('Ended'), owes: 'None', moves: {
    report: { to: ['Ended'], input: reported, owes: 'Owner' },
  } },
})

const question = Schema.Struct({
  to: QuestionRecipient, text: Markdown, expects: AnswerKind,
})
const answer = Schema.Struct({ answer: Answer })
export const questionLine = line({
  null: { from: Schema.Null, owes: 'Anyone', moves: { open: { to: ['Open'], input: question, submission: { move: 'open', input: question } } } },
  Open: { from: Schema.Literal('Open'), owes: 'Recipient', moves: {
    answer: { to: ['Answered'], input: answer, submission: { move: 'answer', input: answer } },
    drop: { to: ['Dropped'], input: why, owes: 'Engine' },
  } },
  Answered: { from: Schema.Literal('Answered'), owes: 'None', moves: {} },
  Dropped: { from: Schema.Literal('Dropped'), owes: 'None', moves: {} },
})

export const proposalLine = line({
  null: { from: Schema.Null, owes: 'Anyone', moves: {
    open: { to: ['Drafting'], input: proposalOpening, submission: { move: 'open', input: proposalOpeningInput } },
    submit: { to: ['Reviewing', 'WaitingForOwner'], input: firstProposal, owes: 'Pipeline',
      submission: { move: 'submit', input: firstProposalInput } },
  } },
  Drafting: { from: Schema.Literal('Drafting'), owes: 'Proposer', moves: {
    submit: { to: ['Reviewing', 'WaitingForOwner'], input: proposalDraft, submission: { move: 'submit', input: proposalDraftInput } },
    // A Settings change is the owner's own act: the owner accepts the draft itself.
    accept: { to: ['Accepted'], input: empty, owes: 'Owner', submission: { move: 'accept', input: empty } },
    remove: { to: ['Removed'], input: empty, owes: 'Engine' },
  } },
  Reviewing: { from: Schema.Literal('Reviewing'), owes: 'Reviewer', moves: {
    assign: { to: ['Reviewing'], input: empty, owes: 'Engine' },
    release: { to: ['Reviewing'], input: reviewRelease, owes: 'Engine' },
    remove: { to: ['Removed'], input: empty, owes: 'Engine' },
    next: { to: ['WaitingForOwner', 'Accepted'], input: proposalReviewReport, submission: { move: 'review', input: reviewFacts } },
    sendBack: { to: ['Drafting'], input: proposalReviewReport },
  } },
  WaitingForOwner: { from: Schema.Literal('WaitingForOwner'), owes: 'Owner', moves: {
    sendBack: { to: ['Drafting'], input: why, submission: { move: 'sendBack', input: why } },
    accept: { to: ['Accepted'], input: empty, submission: { move: 'accept', input: empty } },
    remove: { to: ['Removed'], input: empty, submission: { move: 'remove', input: empty } },
  } },
  Accepted: { from: Schema.Literal('Accepted'), owes: 'None', moves: {} },
  Removed: { from: Schema.Literal('Removed'), owes: 'None', moves: {} },
})

const projectProtocol = protocol({ line: Schema.Literal('Project') }, projectLine)
export const ProjectEvent = Schema.Union([
  projectProtocol.event('null', 'open'),
  projectProtocol.event('Onboarding', 'next'),
  projectProtocol.event('Onboarding', 'apply'),
  projectProtocol.event('Activating', 'next'),
  projectProtocol.event('Activating', 'apply'),
  projectProtocol.event('RollingBack', 'apply'),
  projectProtocol.event('Active', 'apply'),
  projectProtocol.event('Activating', 'back'),
  projectProtocol.event('RollingBack', 'back'),
  projectProtocol.event('Active', 'start'),
  projectProtocol.event('Started', 'apply'),
])
export type ProjectEvent = Of<typeof ProjectEvent>
const projectRequests = [
  projectProtocol.request('null', projectLine.null.moves.open),
  projectProtocol.request('Onboarding', projectLine.Onboarding.moves.next),
  projectProtocol.request('Active', projectLine.Active.moves.start),
]
const taskProtocol = protocol({ line: Schema.Literal('Task'), key: TaskKey }, taskLine)
export const TaskEvent = Schema.Union([
  taskProtocol.event('null', 'open'),
  taskProtocol.event('Sent', 'split'),
  taskProtocol.event('Sent', 'drop'),
  taskProtocol.event('Split', 'drop'),
  taskProtocol.event('Working', 'stop'),
  taskProtocol.event('ReadyToReview', 'drop'),
  taskProtocol.event('Reviewing', 'drop'),
  taskProtocol.event('Requested', 'stopped'),
  taskProtocol.event('Requested', 'close'),
  taskProtocol.event('Requested', 'raise'),
  taskProtocol.event('Dropped', 'drop'),
  taskProtocol.event('Sent', 'addBudget'),
  taskProtocol.event('Working', 'addBudget'),
  taskProtocol.event('Split', 'addBudget'),
  taskProtocol.event('Sent', 'raise'),
  taskProtocol.event('Split', 'raise'),
  taskProtocol.event('Raised', 'split'),
  taskProtocol.event('Raised', 'back'),
  taskProtocol.event('Split', 'next'),
  taskProtocol.event('Split', 'split'),
  taskProtocol.event('Split', 'joinParts'),
  taskProtocol.event('Split', 'redistribute'),
  taskProtocol.event('Sent', 'next'),
  taskProtocol.event('Working', 'next'),
  taskProtocol.event('Working', 'track'),
  taskProtocol.event('Working', 'restart'),
  taskProtocol.event('Working', 'raise'),
  taskProtocol.event('ReadyToReview', 'next'),
  taskProtocol.event('Reviewing', 'assign'),
  taskProtocol.event('Reviewing', 'release'),
  taskProtocol.event('Reviewing', 'next'),
  taskProtocol.event('Reviewing', 'back'),
  taskProtocol.event('Reviewing', 'recheck'),
  taskProtocol.event('Reviewing', 'raise'),
  taskProtocol.event('ReadyToReview', 'recheck'),
  taskProtocol.event('Done', 'back'),
  taskProtocol.event('Raised', 'assess'),
  taskProtocol.event('Raised', 'tryAgain'),
  taskProtocol.event('Raised', 'applyFix'),
  taskProtocol.event('Raised', 'addBudget'),
  taskProtocol.event('Raised', 'takeAsIs'),
  taskProtocol.event('Raised', 'drop'),
])
export type TaskEvent = Of<typeof TaskEvent>
const taskRequests = [
  taskProtocol.request('null', taskLine.null.moves.open),
  taskProtocol.request('Sent', taskLine.Sent.moves.split),
  taskProtocol.request('Sent', taskLine.Sent.moves.raise),
  taskProtocol.request('Raised', taskLine.Raised.moves.back),
  taskProtocol.request('Split', taskLine.Split.moves.joinParts),
  taskProtocol.request('Split', taskLine.Split.moves.redistribute),
  taskProtocol.request('Sent', taskLine.Sent.moves.next),
  taskProtocol.request('Working', taskLine.Working.moves.next),
  taskProtocol.request('Working', taskLine.Working.moves.track),
  // One checked raise input serves the ordinary work raise; the Budget raise is the
  // engine's own move and is never submitted.
  taskProtocol.request('Working', taskLine.Working.moves.raise),
  taskProtocol.request('Reviewing', taskLine.Reviewing.moves.next),
  taskProtocol.request('Requested', taskLine.Requested.moves.stopped),
  taskProtocol.request('Dropped', taskLine.Dropped.moves.drop),
  taskProtocol.request('Raised', taskLine.Raised.moves.assess),
  taskProtocol.request('Raised', taskLine.Raised.moves.tryAgain),
  taskProtocol.request('Raised', taskLine.Raised.moves.addBudget),
  taskProtocol.request('Raised', taskLine.Raised.moves.takeAsIs),
  taskProtocol.request('Raised', taskLine.Raised.moves.drop),
]
const sessionProtocol = protocol({ line: Schema.Literal('Session'), key: StaffSessionKey }, sessionLine)
export const SessionEvent = Schema.Union([
  sessionProtocol.event('null', 'open'),
  sessionProtocol.event('Starting', 'next'),
  sessionProtocol.event('Starting', 'cancel'),
  sessionProtocol.event('Live', 'next'),
  sessionProtocol.event('Live', 'check'),
  sessionProtocol.event('Paused', 'next'),
  sessionProtocol.event('Paused', 'check'),
  sessionProtocol.event('Paused', 'report'),
  sessionProtocol.event('Ended', 'report'),
])
export type SessionEvent = Of<typeof SessionEvent>
const questionProtocol = protocol({ line: Schema.Literal('Question'), owner: QuestionOwner, key: QuestionKey }, questionLine)
export const QuestionEvent = Schema.Union([
  questionProtocol.event('null', 'open'),
  questionProtocol.event('Open', 'answer'),
  questionProtocol.event('Open', 'drop'),
])
export type QuestionEvent = Of<typeof QuestionEvent>
const questionRequests = [
  questionProtocol.request('null', questionLine.null.moves.open),
  questionProtocol.request('Open', questionLine.Open.moves.answer),
]
const proposalProtocol = protocol({ line: Schema.Literal('Proposal'), key: ProposalKey }, proposalLine)
export const ProposalEvent = Schema.Union([
  proposalProtocol.event('null', 'open'),
  proposalProtocol.event('null', 'submit'),
  proposalProtocol.event('Drafting', 'remove'),
  proposalProtocol.event('Reviewing', 'remove'),
  proposalProtocol.event('Drafting', 'submit'),
  proposalProtocol.event('Drafting', 'accept'),
  proposalProtocol.event('Reviewing', 'assign'),
  proposalProtocol.event('Reviewing', 'release'),
  proposalProtocol.event('Reviewing', 'next'),
  proposalProtocol.event('Reviewing', 'sendBack'),
  proposalProtocol.event('WaitingForOwner', 'sendBack'),
  proposalProtocol.event('WaitingForOwner', 'accept'),
  proposalProtocol.event('WaitingForOwner', 'remove'),
])
export type ProposalEvent = Of<typeof ProposalEvent>
const proposalRequests = [
  proposalProtocol.request('null', proposalLine.null.moves.open),
  proposalProtocol.requestAs('null', proposalLine.null.moves.submit, firstFixProposalInput, 'Fix'),
  proposalProtocol.requestAs('null', proposalLine.null.moves.submit, firstContractProposal, 'Contract'),
  proposalProtocol.request('Drafting', proposalLine.Drafting.moves.submit),
  proposalProtocol.request('Drafting', proposalLine.Drafting.moves.accept),
  proposalProtocol.request('Reviewing', proposalLine.Reviewing.moves.next),
  proposalProtocol.request('WaitingForOwner', proposalLine.WaitingForOwner.moves.sendBack),
  proposalProtocol.request('WaitingForOwner', proposalLine.WaitingForOwner.moves.remove),
]
const actProtocol = protocol({ line: Schema.Literal('Act'), key: RelayedActKey }, actLine)
export const ActEvent = Schema.Union([
  actProtocol.event('null', 'relay'),
  actProtocol.event('Asked', 'accept'),
  actProtocol.event('Asked', 'decline'),
  actProtocol.event('Asked', 'withdraw'),
])
export type ActEvent = Of<typeof ActEvent>
const actRequests = [
  actProtocol.request('null', actLine.null.moves.relay),
  actProtocol.request('Asked', actLine.Asked.moves.accept),
  actProtocol.request('Asked', actLine.Asked.moves.decline),
  actProtocol.request('Asked', actLine.Asked.moves.withdraw),
]
export const StoredEvent = Schema.Union([ProjectEvent, TaskEvent, SessionEvent, QuestionEvent, ProposalEvent, ActEvent])
  .check(Schema.makeFilter((event) => event.read < event.number))
export type StoredEvent = Of<typeof StoredEvent>
export const StoredEvents = Schema.Array(StoredEvent)

export const ProjectSubmission = Schema.Union(projectRequests.map(({ schema }) => schema))
export const TaskSubmission = Schema.Union(taskRequests.map(({ schema }) => schema))
export const ProposalSubmission = Schema.Union(proposalRequests.map(({ schema }) => schema))
export const QuestionSubmission = Schema.Union(questionRequests.map(({ schema }) => schema))
export const ActSubmission = Schema.Union(actRequests.map(({ schema }) => schema))
export const Submission = Schema.Union([ProjectSubmission, TaskSubmission, QuestionSubmission, ProposalSubmission, ActSubmission])
export type Submission = Of<typeof Submission>
const requests = [...projectRequests, ...taskRequests, ...questionRequests, ...proposalRequests, ...actRequests]
export const submissionParty = (request: Submission) =>
  requests.find(({ schema }) => Schema.is(schema)(request))?.party
