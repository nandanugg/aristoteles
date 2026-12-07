import { Effect, Schema } from 'effect'
import { readOpenProjectWithHistory, staffAuthority } from '../../../core/actions/staff-session.ts'
import { nextStep } from '../../../core/derived/project/next-step.ts'
import { reportWork, sendTask, taskBrief } from '../../../core/actions/task.ts'
import { runTaskCommands, type TaskCommands } from '../../../core/effects/project-commands.ts'
import { estimateWords, usageOf } from '../../../core/derived/project/usage.ts'
import { projectTaskWords } from '../../words/project.ts'
import { Authority as ProjectAuthority, raiseSpentRoot, submit, submitChecked, type AuthenticatedActor } from '../../../core/actions/project.ts'
import { reportTaskReview } from '../../../core/actions/task-review.ts'
import { decodeQuestionInput } from '../../../core/actions/question.ts'
import {
  Answer as ProjectAnswer, Budget, FileContents, Operation, ProposalSubmission, ReadPosition, RelayedActDraft, RelayedActKey, StaffSessionKey, Rationale, questionLine, TaskDraft, TaskDraftWithPartition, TaskKey, TaskReviewFacts, taskLine, refuse as projectRefuse,
  type Of, type Project, type Refusal as ProjectRefusal, type StoredEvent,
} from '../../../core/schema/project.ts'
import type { Committed, Journal } from '../../../core/services/project.ts'

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

// Opening supplies the owner in YAML. Answers use the full address printed by wait.
export const projectQuestionCommand = (
  journal: Journal, command: 'question' | 'answer', target: string, read: Of<typeof ReadPosition>, yaml: string,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const raw = yield* Effect.try({
    try: (): unknown => Bun.YAML.parse(yaml),
    catch: () => projectRefuse('InvalidInput', Rationale.make('Load a valid YAML question or answer.')),
  })
  if (command === 'answer') {
    const [subject, key, ...extra] = target.split('/')
    if (!subject || !key || extra.length)
      return yield* Effect.fail(projectRefuse('InvalidInput', Rationale.make('Use the full question address printed by work wait.')))
    const owner = subject === 'project' ? { _tag: 'Project' }
      : { _tag: subject.startsWith('proposal:') ? 'Proposal' : 'Task', key: subject }
    const answer = yield* decodeQuestionInput(ProjectAnswer, raw)
    return yield* submit(journal, { read, line: 'Question', owner, key, move: 'answer', input: { answer } })
  }
  const to = yield* decodeQuestionInput(questionLine.null.moves.open.input.fields.to, target === 'owner' ? { _tag: 'Human' } : { _tag: 'Staff', key: target })
  if (!isRecord(raw) || 'to' in raw) {
    return yield* Effect.fail(projectRefuse('InvalidInput', Rationale.make('Address the recipient in the command.')))
  }
  const { key, owner, ...fields } = raw
  return yield* submit(journal, { read, line: 'Question', owner, key, move: 'open', input: { ...fields, to } })
})

const loadTaskYaml = (yaml: string) => Effect.try({
  try: () => Bun.YAML.parse(yaml),
  catch: () => projectRefuse('InvalidInput', Rationale.make('Load a valid YAML task or work report.')),
})
const checkedTaskInput = <S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown) => Effect.mapError(
  Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(value),
  () => projectRefuse('InvalidInput', Rationale.make('Use the checked task or work report form.')),
)

export const projectSendCommand = (
  journal: Journal, read: Of<typeof ReadPosition>, yaml: string,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const request = yield* checkedTaskInput(Schema.Union([
    Schema.Struct({ key: TaskKey, ...TaskDraftWithPartition.fields }),
    Schema.Struct({ key: TaskKey, ...TaskDraft.fields }),
  ]), yield* loadTaskYaml(yaml))
  const { key, ...draft } = request
  return yield* sendTask(journal, key, read, draft)
})

export const projectReportCommand = (
  journal: Journal, target: string, read: Of<typeof ReadPosition>, yaml: string,
  commands?: TaskCommands,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const key = yield* checkedTaskInput(TaskKey, target)
  const report = yield* checkedTaskInput(Schema.Union([taskLine.Working.moves.next.submission.input, taskLine.Working.moves.raise.submission.input, taskLine.Sent.moves.raise.submission.input, taskLine.Sent.moves.next.submission.input]),
    yield* loadTaskYaml(yaml))
  if (Schema.is(taskLine.Sent.moves.raise.submission.input)(report))
    return yield* submitChecked(journal, { read, line: 'Task', key, move: 'tooBig', input: report })
  const committed = yield* reportWork(journal, key, read, report)
  // A result opens its pinned commands whether or not it reports any file. A failure to run
  // or append command evidence leaves the accepted report available for recovery.
  if (commands && Schema.is(taskLine.Working.moves.next.submission.input)(report))
    yield* Effect.result(runTaskCommands(journal, key, commands))
  return committed
})

// The owner extends a run's budget on a Budget raise: one additive Budget value, with a
// dimension Unlimited when it is not given and at least one dimension Limited.
export const projectAddBudgetCommand = (
  journal: Journal, key: Of<typeof TaskKey>, read: Of<typeof ReadPosition>,
  value: Of<typeof Budget>,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const { project } = yield* readOpenProjectWithHistory(journal)
  const task = project.tasks.get(key)
  let basis = read
  if (task && (task.phase._tag === 'Sent' || task.phase._tag === 'Split') && read === project.read) {
    yield* raiseSpentRoot(journal, key)
    const after = (yield* readOpenProjectWithHistory(journal)).project
    if (after.tasks.get(key)?.phase._tag === 'Raised') basis = after.read
  }
  return yield* submit(journal, { read: basis, line: 'Task', key, move: 'addBudget', input: { value } })
})

// One track event is one operation status change; the staff session that owns the attempt
// reports it, and the engine checks the transition.
export const projectTrackCommand = (
  journal: Journal, target: string, read: Of<typeof ReadPosition>, yaml: string,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const key = yield* checkedTaskInput(TaskKey, target)
  const operation = yield* checkedTaskInput(Operation, yield* loadTaskYaml(yaml))
  return yield* submit(journal, { read, line: 'Task', key, move: 'track', input: operation })
})

export const projectReviewCommand = (
  journal: Journal, target: string, read: Of<typeof ReadPosition>, yaml: string,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const key = yield* checkedTaskInput(TaskKey, target)
  const facts = yield* checkedTaskInput(TaskReviewFacts, yield* loadTaskYaml(yaml))
  return yield* reportTaskReview(journal, key, read, facts)
})

export const projectBriefCommand = (journal: Journal, target: string) => Effect.gen(function* () {
  const key = yield* checkedTaskInput(TaskKey, target)
  const { project, task, history, events } = yield* taskBrief(journal, key)
  return projectTaskWords(project, task, null, history, events)
})

// The per-model usage derivation `work usage --model` prints. Every line comes from the one
// core derivation the page's staff rows and gear read; the CLI only lays it out.
export const projectUsageWords = (
  project: Project, events: readonly StoredEvent[],
): readonly Of<typeof FileContents>[] => usageOf(project, events).flatMap(({ subscription, models, estimate }) => [
  `${subscription.key} · ${subscription.provider} ${subscription.plan} · ${subscription.account} · ` +
  `${subscription.usageWindow}-minute window`,
  ...(models.length
    ? models.map((row) => `  ${row.model} · ${row.tokens} tokens`)
    : ['  No recorded usage.']),
  `  ${estimate._tag === 'Estimated' ? 'Estimate ' : ''}${estimateWords(estimate)}`,
]).map((line) => FileContents.make(line))

// The host relays the owner's words, and the owner accepts or declines the ask.
export const projectActCommand = (
  journal: Journal, command: 'relay' | 'accept' | 'decline' | 'withdraw', target: string | undefined,
  read: Of<typeof ReadPosition>, yaml?: string, why?: string,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const invalid = () => projectRefuse('InvalidInput', Rationale.make('Use the checked act target and address.'))
  if (command === 'relay') {
    if (!yaml) return yield* Effect.fail(invalid())
    const input = yield* Effect.try({
      try: (): unknown => Bun.YAML.parse(yaml),
      catch: () => projectRefuse('InvalidInput', Rationale.make('Load a valid YAML act.')),
    })
    const draft = yield* checkedTaskInput(RelayedActDraft, input)
    // The split target carries its own risk judgement (B24).
    return yield* submit(journal, { read, line: 'Act', key: draft.key, move: 'relay',
      input: { words: draft.words, target: draft.target } })
  }
  if (!target) return yield* Effect.fail(invalid())
  const key = yield* checkedTaskInput(RelayedActKey, target)
  if (command === 'accept') return yield* submit(journal, { read, line: 'Act', key, move: 'accept', input: {} })
  if (!why) return yield* Effect.fail(invalid())
  const reason = yield* checkedTaskInput(Rationale, why)
  return yield* submit(journal, { read, line: 'Act', key, move: command, input: { why: reason } })
})

// Authored YAML uses the same proposal intake as the page.
export const projectOnboard = (  journal: Journal, read: Of<typeof ReadPosition>, yaml: string, review?: Effect.Effect<Committed | null, ProjectRefusal>,
): Effect.Effect<Committed, ProjectRefusal, ProjectAuthority> => Effect.gen(function* () {
  const input = yield* Effect.try({
    try: () => Bun.YAML.parse(yaml),
    catch: () => projectRefuse('InvalidInput', Rationale.make('Load a valid YAML proposal or response.')),
  })
  const checked = Schema.decodeUnknownOption(ProposalSubmission, { onExcessProperty: 'error' })(isRecord(input) ? { ...input, read } : input)
  if (checked._tag === 'None')
    return yield* Effect.fail(projectRefuse('InvalidInput', Rationale.make('Use the checked onboarding submission.')))
  const committed = yield* submitChecked(journal, checked.value)
  if (review && (committed.event.from !== null || committed.event.move === 'submit')) yield* Effect.result(review)
  return committed
})

// The credential adapter resolves a token to its lifetime before using the shared selection.
export const waitOnProject = (
  journal: Journal, authenticate: Effect.Effect<Of<typeof StaffSessionKey>, ProjectRefusal>, on?: Of<typeof ReadPosition>,
) => Effect.gen(function* () {
  const key = yield* authenticate
  const { project, history } = yield* readOpenProjectWithHistory(journal)
  const session = yield* staffAuthority(project, key)
  const events = (yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) => event.number <= project.read)
  return { project, history, session, events, step: nextStep(project, session, events, on) }
})

export const waitOnTaskReview = (
  journal: Journal, authenticate: Effect.Effect<AuthenticatedActor, ProjectRefusal>,
) => Effect.gen(function* () {
  const actor = yield* authenticate
  const { project, history, events } = yield* readOpenProjectWithHistory(journal)
  if (actor._tag === 'Review' && actor.line === 'Task') {
    const session = yield* staffAuthority(project, actor.session.key)
    const task = project.tasks.get(actor.key)
    const assigned = task?.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Assigned'
      ? task.phase.assignment
      : task?.phase._tag === 'Requested' && task.phase.target._tag === 'Review'
        ? task.phase.target.assignment : undefined
    if (assigned && assigned.actor.key === session.key && actor.session.staff === session.staff &&
        assigned.queuedIn === actor.queuedIn) {
      return { project, task: task!, history, events }
    }
  }
  return yield* Effect.fail(projectRefuse('RetiredSession', Rationale.make('Use the current child assigned to review this task.')))
})
