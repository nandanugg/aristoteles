import { Result, Schema } from 'effect'
import { guideText } from '../../guides/registry.ts'
import type { OwnerWait } from '../../core/derived/project/owner-waits.ts'
import type { StaffLiveness } from '../../core/derived/project/liveness.ts'
import { waitKind, type WaitKind } from '../../core/derived/project/wait-kind.ts'
import { addedBudget, noHistory, runSpentTokens, type History } from '../../core/state/history.ts'
import { collectedReview, currentCollectedFiles, type CollectedReview, type CurrentCollection } from '../../core/state/parent-review.ts'
import { acceptedDirections } from '../../core/derived/project/next-step.ts'
import { recheckUnaffected } from '../../core/derived/project/guidance-changes.ts'
import { taskCarriedResults } from '../../core/derived/project/task-tree.ts'
import { heldTasks } from '../../core/derived/project/session-read.ts'
import { raisedWaiter } from '../../core/derived/project/raises.ts'
import { recheckChange } from '../../core/derived/project/work-layout.ts'
import { sessionWaits, staffWaitReason, taskDutyOf, waitReason, type StaffWaitReason } from '../../core/derived/project/waits.ts'
import { hostReviewQueue } from '../../core/state/host-review.ts'
import { Address, AttemptNumber, DirectionVersion, EventNumber, FileContents, Introduction, ItemState, LineNumber, Markdown, ModelName, Name, ProposalSubject, Quote, Rationale, RoleKey, Summary, TaskKey, Words, acceptedContract, actorFor, attemptToObserve, basisPartition, fixDuty, hostRole, inheritedAttempt, observationWaits, parentOf, pendingFix, raisedReason, runLimit, runRoot, responsibilityOf, roleOf, sameActor, staffByKey, staffCheckOrder, staffModelForRole, staffOf, staffOfSession, taskReviewStaff, proposalText, moveTask, workSession, settingsOf, runnerId, taskAdmission, taskDropNotice, taskDropRequest, taskMembership, taskReviewCriteria, taskRole, taskReviewer, unsettledAttempt, type ActMove, type Budget, type ContractText, type ContractValue, type Direction, type Evidence, type PreviousResult, type PartitionDraft, type ProposalValue, type RelayedAct, type ReviewCriterion, type Risk, type LiveSession, type Of, type Operation, type Project, type Proposal, type Question, type QuestionEvent, type ReadPosition, type Refusal, type ReviewFindings, type Runner, type StaffSession, type StaffingPlan, type Subscription, type TaskEvent, type TaskReviewFindings, type TaskPhase, type StoredEvent, type Task, type Party, type Staff, type StaffKey, type Timestamp, type WaitReason } from '../../core/schema/project.ts'
import { operationFailures, taskOperations } from '../../core/derived/project/operations.ts'
import { staffCheckFacts, staffCheckOpen } from '../../core/derived/project/staff-rows.ts'

// The task brief is the adapter's own checked text: the engine never stores it.
export const TaskBriefText = Schema.String
  .check(Schema.isPattern(/[^\s\0]/u), Schema.makeFilter((value) => !value.includes('\0')))
  .pipe(Schema.brand('TaskBriefText'))
export type TaskBriefText = Of<typeof TaskBriefText>

// One summary inline in Pyramid order, for titles and compact owner lines.
export const summaryWords = (summary: Of<typeof Summary>): string =>
  [String(summary.lead), ...summary.points.map(String)].join(' ')

// A review criterion's own words: the staff brief, or the contract promise text.
export const criterionBrief = (criterion: ReviewCriterion): string =>
  criterion._tag === 'Contract' ? String(criterion.text) : String(criterion.brief)

// Every next attempt opens by observing what the earlier attempt left. The three
// outcomes keep a partly applied change from being redone as fresh work.
const observationWords = (attempt: Of<typeof AttemptNumber>, subject = ''): readonly string[] => [
  `Observe what attempt ${attempt}${subject} left and report it.`,
  '  Already done: that is the result; do not redo it.',
  '  Not done: do it.',
  '  Partly done: report what stands first, then finish it.',
]

const sourceWords = (source: Of<typeof Evidence>['source']): string =>
  source._tag === 'Artifact' ? ` · artifact ${source.name}`
    : source._tag === 'Part' ? ` (source ${source.task} at ${source.doneIn})` : ''

// One operation line names its kind and handle, its status, and the evidence a failure
// rests on. The list is the attempt's own record; a Running operation is never hidden.
const operationWords = (operations: readonly Of<typeof Operation>[]): readonly string[] =>
  operations.length === 0 ? [] : ['Operations:', ...operations.map(({ kind, handle, status, previous }) =>
    `- ${kind} · ${handle} · ${status._tag}` +
    (previous._tag === 'Present' ? ` · retries ${previous.handle}` : '') +
    (status._tag === 'Failed' ? ' · ' + status.evidence.map(taskEvidenceWords).join('; ') : ''))]

const failureWords = (events: readonly StoredEvent[]): readonly string[] => {
  const failures = operationFailures(events)
  return failures.length === 0 ? [] : ['Operation failures by kind: ' +
    failures.map(({ kind, failures: count }) => `${kind} ×${count}`).join(', ')]
}
const taskEvidenceWords = (evidence: Of<typeof Quote> | Of<typeof Evidence>): string => {
  if (!('observed' in evidence)) {
    const { file, lines, text } = evidence
    return `${file}:${lines.first}–${lines.last} ${text}`
  }
  const { observed, source } = evidence
  const observedWords = observed._tag === 'Quote'
    ? `${observed.file}:${observed.lines.first}–${observed.lines.last} ${observed.text}`
    : `${observed.command.text} (exit ${observed.exit}) ${observed.stdout}${observed.stderr}`
  return observedWords + sourceWords(source)
}
// An item records how its Done result was observed: a fixed ref or a moving snapshot.
const itemStateWords = (state: Of<typeof ItemState>): string =>
  state._tag === 'Revision' ? `Revision ${state.ref}` : state._tag


// The old card words, mapped from the proposal line's own phase. An open question wins, as
// the old cards showed Question above the review state. A proposal sent back is Revising; a
// first draft or a first review is Assessing.
export const proposalStateWords = (proposal: Proposal): string => {
  if ([...proposal.questions.values()].some((question) => question.state._tag === 'Open')) return 'Question'
  switch (proposal.phase._tag) {
    case 'WaitingForOwner': return 'Ready'
    case 'Accepted': return 'Accepted'
    case 'Removed': return 'Removed'
    case 'Reviewing': return proposal.retryCount > 0 ? 'Revising' : 'Assessing'
    case 'Drafting': return proposal.phase.feedback._tag === 'None' ? 'Assessing' : 'Revising'
  }
}


// The accepted version a proposal was based on, or the first version of its kind.
export const proposalBasisWords = (basis: Proposal['basis']): string =>
  basis._tag === 'None' ? 'first version' : `based on version ${basis.version.number}`

// A contract promise carries its own text; the number and ordinal are display words read from
// the contract that applies, never stored on the criterion.
export const criterionWords = (criterion: ReviewCriterion): string =>
  criterion._tag === 'Contract' ? 'Contract promise' : criterion.name

export const taskCriterionWords = (project: Project, task: Task, criterion: ReviewCriterion): string => {
  if (criterion._tag !== 'Contract') return criterion.name
  const owner = task.work._tag === 'Parent' ? task : parentOf(project, task.key)
  const contract = owner ? acceptedContract(project, owner.key) : undefined
  const index = contract?.value.promises.findIndex((promise) => promise === criterion.text) ?? -1
  return contract && index >= 0 ? `Contract ${contract.number} promise ${index + 1}` : 'Contract promise'
}

// A contract basis names a partition by its accepted event. Resolve it through the parent
// that still carries that partition; a replaced partition is shown by its number alone.
export const contractBasisWords = (project: Project, basis: Of<typeof ContractValue>['basis']): string => {
  if (basis._tag === 'None') return 'no pinned partition'
  const partition = basisPartition(project, basis)
  return partition
    ? `partition ${basis.partition} · ${partition.parts.map((part) =>
      `${project.tasks.get(part.task)?.name ?? part.task} ${part.order._tag}`).join(', ')}`
    : `partition ${basis.partition} · no current partition`
}

const brokenPromiseWords = (
  promises: readonly { readonly text: Of<typeof ContractText>; readonly evidence: Of<typeof Evidence> }[],
): readonly string[] => promises.map(({ text, evidence }) =>
  `Broken promise: ${text} · ${taskEvidenceWords(evidence)}`)

const previousWords = (previous: Of<typeof PreviousResult>): readonly string[] =>
  previous._tag === 'Present' ? [
    `Previous result: ${previous.result.answer}`,
    ...previous.result.files.flatMap((file) => {
      const text = file.image._tag === 'Present' ? file.image.contents : file.image.previousContents
      return [`Previous ${file.path}${file.image._tag === 'Deleted' ? ' (deleted)' : ''}:`,
        ...(text === '' ? ['  (empty)'] : text.split(/\r?\n/u))]
    }),
  ] : []

const collectedWords = (items: readonly CollectedReview[]): readonly string[] =>
  items.flatMap(({ reference, completion, inputs }) => [
    `Collected result ${reference.task} · reported at ${completion.result.reportedIn}, Done at ${reference.doneIn}`,
    ...(completion.result._tag === 'Attempt' ? completion.result.files.map((file) => JSON.stringify({ source: reference, ...file })) : []),
    ...(completion.result._tag === 'Attempt' && completion.result.state._tag !== 'None'
      ? [`Item state ${reference.task}: ${itemStateWords(completion.result.state)}`] : []),
    ...completion.outcomes.map((outcome) =>
      `${criterionWords(outcome.criterion)}: ${outcome._tag} · ${taskEvidenceWords(outcome.evidence)}` +
      `${outcome.evidence.observed._tag === 'CommandOutput' && outcome.evidence.source._tag !== 'Part'
        ? ` (source ${reference.task} at ${reference.doneIn})` : ''}`),
    ...collectedWords(inputs),
  ])

// The evidence display resolves every cited passage against the current serial whole, so an
// obsolete line in a reused image is shown with the text and owner that actually stand.
const currentWords = (files: CurrentCollection): readonly string[] =>
  [...files.values()].flatMap(({ path, file, owners }) => {
    const contents = file.image._tag === 'Present' ? file.image.contents : file.image.previousContents
    const text = contents.split(/\r?\n/u)
    if (text.at(-1) === '') text.pop()
    return [
      `Current ${path}:`,
      ...(text.length ? text.map((line, index) => {
        const owner = owners.get(LineNumber.make(index + 1)) ?? []
        return `  ${index + 1}: ${line}${owner.length
          ? ' · changed by ' + owner.map(({ task, doneIn }) => `${task} at ${doneIn}`).join(', ') : ''}`
      }) : ['  (empty)']),
    ]
  })

// The exact characteristics folders a working or reviewing child should read and update:
// one per distinct other model among the task's sender, reviewer and worker roles, with the
// model that actually works each role. The child's own model is omitted, and equal models
// never get a folder.
const characteristicsWords = (
  project: Project, task: Task, ownModel: Of<typeof ModelName>,
): readonly string[] => {
  const entries: Array<{ readonly model: Of<typeof ModelName>; readonly roles: string[] }> = []
  const add = (role: string, model: Of<typeof ModelName>) => {
    if (model === ownModel) return
    const existing = entries.find((entry) => entry.model === model)
    if (existing) {
      if (!existing.roles.includes(role)) existing.roles.push(role)
    } else entries.push({ model, roles: [role] })
  }
  const parent = parentOf(project, task.key)
  if (parent) {
    const key = taskRole(parent)
    const sender = staffOf(project, key)
    if (sender) add('sender', staffModelForRole(sender, key))
  } else {
    const hostRoleKey = hostRole(project).key
    const host = staffOf(project, hostRoleKey)
    if (host) add('sender', staffModelForRole(host, hostRoleKey))
  }
  const reviewRole = taskReviewer(task)
  const reviewer = taskReviewStaff(project, task)
  if (reviewer) add('reviewer', staffModelForRole(reviewer, reviewRole))
  const workerRole = taskRole(task)
  const worker = staffOf(project, workerRole)
  if (worker) add('worker', staffModelForRole(worker, workerRole))
  if (!entries.length) return []
  return [
    'Characteristics:',
    ...entries.map(({ model, roles }) =>
      `- .aristoteles/characteristics/${ownModel}-to-${model}/ — ${roles.join(', ')}: read and update before you interact with ${model}.`),
  ]
}

export const projectTaskWords = (
  project: Project, task: Task, blocked: Refusal['why'] | null = null, history: History = noHistory,
  events: readonly StoredEvent[] = [], viewerModel?: Of<typeof ModelName>,
): Of<typeof TaskBriefText> => {
  const { phase } = task
  const pending = taskDropRequest(task)
  const parent = parentOf(project, task.key)
  const proposal = phase._tag === 'Raised' ? pendingFix(project, task.key) : undefined
  const contract = parent ? acceptedContract(project, parent.key) : undefined
  const retained = phase._tag === 'Raised' && phase.retained._tag === 'Retained' ? phase.retained.result : undefined
  const result = phase._tag === 'Reviewing' || phase._tag === 'ReadyToReview' || phase._tag === 'Done' ? phase.result
    : phase._tag === 'Split' && phase.feedback._tag === 'Review' ? phase.feedback.result : retained
  const recheck = (phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing') && phase.basis._tag === 'Recheck'
    ? phase.basis : undefined
  const collected = result?._tag === 'CollectedResults' ? collectedReview(project, history, result) : undefined
  const current = result?._tag === 'CollectedResults' ? currentCollectedFiles(project, history, result) : undefined
  const unsettled = unsettledAttempt(task)
  // The one derivation of the observation duty, the same value the start and report guards
  // ask. The earlier attempt is shown once: as the task's own notice or as its ancestor's.
  const duty = attemptToObserve(project, task)
  const from = inheritedAttempt(project, task)
  // The nearest started ancestor may sit above the direct parent; name that task.
  const inherited = phase._tag !== 'ReadyToReview' && phase._tag !== 'Reviewing' &&
    phase._tag !== 'Done' && phase._tag !== 'Dropped' && phase._tag !== 'Raised' &&
    from !== undefined && Number(from.attempt) === Number(duty) ? from : undefined
  const ownNotice = (phase._tag === 'Working' || phase._tag === 'Sent' || phase._tag === 'Split') &&
    duty !== undefined && inherited === undefined ? duty : undefined
  const waits = observationWaits(project, task)
  return TaskBriefText.make([
    ...(ownNotice === undefined ? [] : [
      ...observationWords(ownNotice),
      ...(unsettled === undefined ? [] : [`Attempt ${unsettled} has no reported result; it stays unsettled.`]),
    ]),
    ...(inherited === undefined ? [] : observationWords(inherited.attempt, ` of ${inherited.task.key}`)),
    ...waits.flatMap((key) => {
      const prior = project.tasks.get(key)
      const attempt = prior && unsettledAttempt(prior)
      return attempt === undefined ? [] : [
        ...observationWords(attempt, ` of ${key}`),
        `This part waits until ${key} attempt ${attempt} is observed and reported.`,
      ]
    }),
    `Task ${task.key}: ${task.name}`,
    `Brief: ${task.brief}`,
    ...(task.labels.length ? [`Labels: ${task.labels.map(({ name, value }) => `${name}=${value}`).join(' · ')}`] : []),
    ...(task.artifact._tag === 'Named' ? [`Artifact: ${task.artifact.name} · ${task.artifact.instance}`] : []),
    `Direction: ${task.direction.value.name} (version ${task.direction.number})`,
    `Role: ${roleOf(project.roles, taskRole(task))?.name ?? taskRole(task)} (responsibility version ${task.responsibility.number})`,
    ...task.responsibility.value.duties,
    `Reviewer ${roleOf(project.roles, taskReviewer(task))?.name ?? taskReviewer(task)}` +
      ` (responsibility version ${task.reviewerResponsibility.number})`,
    ...task.reviewerResponsibility.value.duties,
    ...task.direction.value.stages.map((stage) => `${stage.name}: ${stage.brief}`),
    ...taskReviewCriteria(project, task).map((rule) => `${taskCriterionWords(project, task, rule)}: ${criterionBrief(rule)}`),
    ...(viewerModel === undefined ? [] : characteristicsWords(project, task, viewerModel)),
    `Phase: ${phase._tag}`,
    ...(() => {
      // A root task carries its run settings; every part reads its run's one limit.
      const root = runRoot(project, task)
      const run = root.run
      const limit = runLimit(root, addedBudget(history, root.key))
      const limitWords = limit === undefined ? ''
        : [
          limit.tokens._tag === 'Limited' ? `${limit.tokens.max} tokens` : 'unlimited tokens',
          limit.minutes._tag === 'Limited' ? `${limit.minutes.max}m` : 'unlimited minutes',
        ].join(' · ')
      const budgetWords = (budget: Budget) => [
        budget.tokens._tag === 'Limited' ? `${budget.tokens.max} tokens` : 'unlimited tokens',
        budget.minutes._tag === 'Limited' ? `${budget.minutes.max}m` : 'unlimited minutes',
      ].join(' · ')
      return [
        ...(run._tag === 'Run' ? [
          `Run basis: ${run.basis._tag === 'Previous' ? run.basis.task : 'None'}`,
          `Run budget: ${budgetWords(run.budget)}`,
          `Run concurrency: ${run.concurrency}`,
        ] : []),
        ...(limit === undefined ? []
          : [`Run budget used: ${runSpentTokens(history, root.key)} tokens · limit ${limitWords}`]),
      ]
    })(),
    ...(pending ? [taskDropNotice(pending)] : []),
    ...(pending
      ? [pending.work._tag === 'Attempt'
        ? `Stopping attempt ${pending.work.attempt} needs its finding; without it the drop stays unsettled.`
        : 'Stopping this review needs its finding.'] : []),
    ...(phase._tag === 'Dropped' && unsettled !== undefined
      ? [`Attempt ${unsettled} has no reported result; its sender reports what it found to settle the drop.`] : []),
    ...(parent ? [`Parent: ${parent.key}`] : []),
    ...(taskMembership(project, task) === 'Replaced' ? ['This part was replaced.'] : []),
    ...(phase._tag === 'Sent' && taskAdmission(project, task) === 'Predecessor' ? ['Waiting for the preceding part.'] : []),
    ...(phase._tag === 'Sent' && taskAdmission(project, task) === 'Contract' ? ['Waiting for the parent’s accepted contract.'] : []),
    ...(contract ? [
      `Contract (version ${contract.number}) for ${parent?.key}:`,
      ...contract.value.promises.map((promise) => '- ' + promise),
      ...(contract.value.basis._tag === 'Present' ? [`Partition basis: ${contractBasisWords(project, contract.value.basis)}`] : []),
    ] : []),
    ...(task.work._tag === 'Parent' ? [task.work.partition.why, task.work.partition.reviewFit,
      ...task.work.partition.parts.map((part) => {
        const child = project.tasks.get(part.task)
        const name = child?.name ?? part.task
        const role = child ? roleOf(project.roles, taskRole(child))?.name ?? taskRole(child) : part.task
        const labels = child?.labels.length ? ' · ' + child.labels.map(({ name, value }) => name + '=' + value).join(', ') : ''
        const artifact = child?.artifact._tag === 'Named' ? ` · artifact ${child.artifact.name}=${child.artifact.instance}` : ''
        return `${name} (${part.task}) · ${role} · ${part.order._tag}${part.order._tag === 'Serial' ? ' · after ' + part.order.after.join(', ') + ' (' + part.order.needs + ')' : ''} · ${part.why}${labels}${artifact}`
      }),
      ...taskCarriedResults(project, task).map((part) =>
        `Carried ${part.name} (${part.key}) · Done at ${part.changedIn}` +
        (part.phase._tag === 'Done' && part.phase.result._tag === 'Attempt' && part.phase.result.state._tag !== 'None'
          ? ` · ${itemStateWords(part.phase.result.state)}` : '')),
    ] : []),
    ...(collected ? Result.isSuccess(collected) ? collectedWords(collected.success) : [collected.failure.why] : []),
    ...(current && Result.isSuccess(current) ? currentWords(current.success) : []),
    ...(phase._tag === 'Working' ? [`Attempt ${phase.attempt.number}`] : []),
    ...operationWords(taskOperations(task)),
    ...(result?._tag === 'Attempt' && result.found._tag !== 'None'
      ? [`Found: ${result.found._tag} · ${result.found.evidence.map(taskEvidenceWords).join('; ')}`] : []),
    ...(result?._tag === 'Attempt' && result.state._tag !== 'None'
      ? [`Item state: ${itemStateWords(result.state)}`] : []),
    ...((phase._tag === 'Working' || phase._tag === 'Sent') ? previousWords(phase.previous) : []),
    ...((phase._tag === 'Working' || phase._tag === 'Sent') ? (() => {
      const feedback = phase._tag === 'Working' ? phase.attempt.feedback : phase.feedback
      return feedback._tag === 'Review' ? feedback.breaks.map((outcome) => {
        const guide = outcome.criterion._tag === 'Rule' && outcome.criterion.verification._tag === 'Prompt'
          ? ` · reread ${outcome.criterion.verification.source.file}` : ''
        return `Review feedback for ${taskCriterionWords(project, task, outcome.criterion)}: ${taskEvidenceWords(outcome.evidence)}${guide}`
      })
        : feedback._tag === 'BrokenPromise' ? brokenPromiseWords(feedback.promises) : []
    })() : []),
    ...(phase._tag === 'Split' && phase.feedback._tag === 'BrokenPromise' ? brokenPromiseWords(phase.feedback.promises) : []),
    ...(phase._tag === 'Raised' ? [
      `Reason: ${raisedReason(phase)}`,
      ...failureWords(events),
      ...(phase.cause._tag === 'Brief' || phase.cause._tag === 'Budget'
        ? [phase.cause.why] : phase.cause.evidence.map(taskEvidenceWords)),
      ...(phase.found._tag === 'None'
        ? [] : [`Found: ${phase.found._tag} · ${phase.found.evidence.map(taskEvidenceWords).join('; ')}`]),
      ...(retained?._tag === 'Attempt' ? [`Finished result: ${retained.answer}`] : []),
      ...(phase.fix._tag !== 'Unassessed' ? [
        `Assessment: ${phase.fix.assessment.missed} · ${phase.fix.assessment.why}`,
        ...(phase.fix.assessment.missed === 'MovingArtifact' ? ['Work from the artifact’s current state.'] : []),
        ...(proposal ? [
          `Fix proposal ${proposal.key} · ${proposal.phase._tag}`,
        ] : []),
      ] : []),
    ] : []),
    ...(phase._tag === 'Done' && phase.accepted._tag === 'Owner' ? [`Taken as is: ${phase.accepted.why}`] : []),
    ...(recheck ? [
      `Recheck of Done under direction version ${recheck.direction.number}`,
      ...recheck.changed.map((criterion) => `To check: ${taskCriterionWords(project, task, criterion)}: ${criterionBrief(criterion)}`),
      ...recheck.removed.map((criterion) => `Removed guidance: ${taskCriterionWords(project, task, criterion)}: ${criterionBrief(criterion)}`),
      ...recheckUnaffected(project, task, recheck).map((outcome) =>
        `Unaffected outcome: ${taskCriterionWords(project, task, outcome.criterion)} · ${outcome._tag}`),
    ] : []),
    ...(phase._tag === 'Dropped' ? [`Dropped: ${phase.why}`,
      ...(phase.found._tag === 'None'
        ? [] : [`Found: ${phase.found._tag} · ${phase.found.evidence.map(taskEvidenceWords).join('; ')}`])] : []),
    ...(phase._tag === 'ReadyToReview' ? [blocked ?? 'Waiting for the committed command outcomes.'] : []),
    ...(phase._tag === 'Reviewing' || phase._tag === 'Done' ? phase.outcomes.map((outcome) =>
      `${taskCriterionWords(project, task, outcome.criterion)}: ${outcome._tag} · ${taskEvidenceWords(outcome.evidence)}`) : []),
    ...taskActs(project, task),
  ].join('\n'))
}

export const questionAddressText = ({ owner, key }: Pick<QuestionEvent, 'owner' | 'key'>) =>
  `${owner._tag === 'Project' ? 'project' : owner.key}/${key}` as const

export const actMoveWords = (move: Of<typeof ActMove>): string => {
  switch (move._tag) {
    case 'Answer': return `Answer question ${questionAddressText(move)}`
    case 'SendBack': return `Send back proposal ${move.proposal}`
    case 'Back': return `Back task ${move.task} with a corrected summary and brief`
    case 'TakeAsIs': return `Take task ${move.task} as is`
    case 'TryAgain': return `Try task ${move.task} again`
    case 'Drop': return `Drop task ${move.task}`
    case 'Accept': return `Accept proposal ${move.proposal}`
    case 'Settings': return `Change project settings to retry limit ${move.retryLimit} and host wait ${move.hostWait} minutes: ${move.why}`
    case 'AddBudget': return `Add budget to task ${move.task}`
    case 'Remove': return `Remove proposal ${move.proposal}: ${move.why}`
    case 'Start': return 'Accept and activate the onboarding drafts'
    case 'Split': return `Split task ${move.task} into ${move.partition.parts.length} parts`
    case 'Usage': return `Record ${move.tokens} tokens for session ${move.session}`
    case 'Activation': return `${move.step} activation`
  }
}

const sessionOwnerWords = (project: Project, key: RelayedAct['relayedBy']) => {
  const session = project.sessions.get(key)
  return session ? `${staffOfSession(project, session)?.name ?? session.staff} (${key})` : key
}

export const relayedActWords = (project: Project, act: RelayedAct): string => [
  `Relayed act ${act.key} · ${act.phase._tag}`,
  `Relayed by ${sessionOwnerWords(project, act.relayedBy)}`,
  `Words: ${act.words}`,
  `Move: ${actMoveWords(act.move)}`,
  `Applied in event ${act.phase.in}`,
].join('\n')

const taskActs = (project: Project, task: Task) =>
  [...project.acts.values()].filter((act) => moveTask(act.move) === task.key).map((act) => relayedActWords(project, act))

const questionAnswerWords = (expects: Question['expects']) => {
  const kind = `Answer kind ${expects._tag}`
  switch (expects._tag) {
    case 'ShortAnswer': return `${kind} with one line of text.`
    case 'Markdown': return `${kind} with Markdown text.`
    case 'OneChoice':
    case 'ManyChoices': return `${kind} with zero-based picks. Options ${JSON.stringify(expects.options)}`
    case 'Matrix': return `${kind} with one zero-based column per row. Rows ${JSON.stringify(expects.rows)}. Columns ${JSON.stringify(expects.columns)}`
  }
}

export const projectQuestionWords = (
  { question, owner }: { readonly question: Question; readonly owner: QuestionEvent['owner'] },
  read: Of<typeof ReadPosition>,
): readonly [Of<typeof Markdown>, Of<typeof Markdown>, Of<typeof FileContents>] =>
  [question.text, Markdown.make(questionAnswerWords(question.expects)), FileContents.make(guideText('pointer/Answer', { address: questionAddressText({ owner, key: question.key }), read }))]

const encodeDirection = Schema.encodeSync(DirectionVersion)

// Staff see a direction's staff text; its owner summary and standard summaries stay off staff output.
const staffDirectionJson = (value: unknown): string =>
  JSON.stringify(value, (key, field) => key === 'summary' ? undefined : field, 2)

// The one wording for what waits on the owner read-only: the owner decides in conversation
// and tells the host, who relays their checked act. A decision list is shown only when the wait
// names concrete choices.
export type TellHostMatter =
  | 'decide'
  | 'raise'
  | 'change'
  | 'changeAnything'
  | 'answer'
  | 'settleDrop'

export const tellHostWords = (
  matter: TellHostMatter,
  decisions: readonly string[] = [],
): string => {
  const listed = decisions.length === 0 ? '' : `: ${decisions.join(', ')}`
  switch (matter) {
    case 'decide': return `Tell the host what you decide${listed}.`
    case 'raise': return `Tell the host what you decide about this raise${listed}.`
    case 'change': return 'Tell the host what to change.'
    case 'changeAnything': return 'To change anything, tell the host.'
    case 'answer': return 'To answer, tell the host.'
    case 'settleDrop': return 'Tell the host what you found to settle the drop.'
  }
}

// The one wording for a staff member's custom instruction across the page, session
// introductions, session launches and the staff trial.
export const staffInstructionLabel = 'Custom instruction'
export const staffInstructionWords = (staff: Pick<Staff, 'brief'>): string =>
  staff.brief._tag === 'Present' ? String(staff.brief.text) : 'None'
export const withStaffBrief = (prompt: string, staff: Pick<Staff, 'brief'>): string =>
  staff.brief._tag === 'Present'
    ? `${prompt}\n\n${staffInstructionLabel}: ${staffInstructionWords(staff)}`
    : prompt

export const projectIntroductionWords = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  session: LiveSession, read: Of<typeof ReadPosition>,
): Of<typeof Introduction> => {
  const staff = staffOfSession(project, session)
  if (!staff) return Introduction.make('The session’s staffing version is missing.')
  const roles = staff.roles.flatMap((assigned) => {
    const role = roleOf(project.roles, assigned)
    if (!role) return []
    const responsibility = responsibilityOf(project, role.key, guidance)
    if (!responsibility) return []
    const { introduction, duties } = responsibility.value
    return [`Role ${role.name}`, introduction, ...duties.map((duty) => `- ${duty}`)]
  })
  const directions = acceptedDirections(project, guidance)
  return Introduction.make([
    `Session introduction for ${staff.name}`,
    ...(staff.brief._tag === 'Present' ? [`${staffInstructionLabel}: ${staffInstructionWords(staff)}`] : []),
    ...roles,
    ...(directions.length ? directions.flatMap((direction) => [
      `Accepted direction ${direction.value.name} (version ${direction.number})`,
      staffDirectionJson(encodeDirection(direction)),
    ]) : ['No accepted directions yet.']),
    ...(project.acts.size ? ['Relayed owner acts:', ...[...project.acts.values()].map((act) => relayedActWords(project, act))] : []),
    guideText('pointer/ContinueWait', { read }),
  ].join('\n'))
}

const reviewFindingsWords = (findings: ReviewFindings | TaskReviewFindings) => [
  ...findings.outcomes.map((outcome) => `${criterionWords(outcome.criterion)} · ${outcome._tag} · ${taskEvidenceWords(outcome.evidence)}`),
  ...findings.notes.map(({ text, evidence }) => `${text} · ${taskEvidenceWords(evidence)}`),
]

// The one T3 Code thread link.
export const threadHref = (id: Of<typeof Address.Runner>): string =>
  'https://app.t3.codes/threads/' + id

// One address word for every runner tag; a new tag fails the switch.
export const addressWords = (address: Of<typeof Runner>): string => {
  switch (address._tag) {
    case 'Pane': return `pane ${address.id}`
    case 'Thread': return `thread ${runnerId(address)}`
    default: return address
  }
}

// A thread that does not answer a stop request is the owner's to settle in T3 Code.
export const threadNotStoppedWords = (staff: Staff): Of<typeof Markdown> =>
  Markdown.make(`${staff.name} hasn't stopped — stop it in T3 Code`)

export const threadNotStoppedRefusal = (address: Extract<Runner, { _tag: 'Thread' }>): Of<typeof Rationale> =>
  Rationale.make(`The T3 Code thread has not stopped. Stop it in T3 Code: ${threadHref(runnerId(address))}`)

export const threadStartedUnrecordedRefusal = (address: Extract<Runner, { _tag: 'Thread' }>): Of<typeof Rationale> =>
  Rationale.make(`The staff session started but could not be recorded. Stop it in T3 Code: ${threadHref(runnerId(address))}`)

// The work a live session holds now: a Working attempt, a Requested stop, or an assigned review.
export const sessionWorkWords = (project: Project, session: StaffSession): Of<typeof Markdown> | null => {
  if (session._tag !== 'Live' && session._tag !== 'Paused') return null
  const [task] = heldTasks(project, session.key)
  return task === undefined ? null : Markdown.make(`Current work · ${task.name}`)
}

// A Thread that still holds a requested stop has not answered it after the host wait. The
// stop's recorded event time is the clock; the owner settles it in T3 Code.
export const threadNotStopped = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  session: StaffSession, events: readonly StoredEvent[], now: number,
): Of<typeof Markdown> | null => {
  if (session._tag !== 'Live' && session._tag !== 'Paused') return null
  const staff = staffOfSession(project, session)
  const task = [...project.tasks.values()].find((candidate) =>
    candidate.phase._tag === 'Requested' && workSession(candidate.phase) === session.key)
  if (task === undefined) return null
  const requested = events.findLast((event) => event.line === 'Task' && event.key === task.key &&
    event.from === 'Working' && event.move === 'stop')
  if (requested === undefined) return null
  const wait = Number(settingsOf(project, guidance).hostWait) * 60_000
  if (now - requested.at.epochMilliseconds <= wait) return null
  return staff ? threadNotStoppedWords(staff) : null
}

export const sessionUpdateWords = (project: Project, session: LiveSession, event: StoredEvent): Of<typeof Markdown> => {
  const prefix = `Event ${event.number}`
  const words = (() => {
    switch (event.line) {
      case 'Project': {
        if (event.move === 'apply') {
          if (event.input._tag === 'Version') {
            const { version } = event.input
            return `Applied shared guidance ${version.kind}/${version.name} version ${version.number}`
          }
          const proposal = event.input._tag === 'Proposal' ? project.proposals.get(event.input.proposal) : undefined
          if (proposal?.phase._tag === 'Accepted') {
            const { value } = proposal.subject
            const { number } = proposal.phase
            switch (value._tag) {
              case 'Role': {
                switch (value.change._tag) {
                  case 'Added':
                    return [`Added role ${value.change.name} (version ${number})`,
                      value.change.introduction, ...value.change.duties.map((duty) => '- ' + duty)].join('\n')
                  case 'Edited':
                    return [`Applied responsibility for ${roleOf(project.roles, value.change.role)?.name ?? value.change.role} (version ${number})`,
                      value.change.introduction, ...value.change.duties.map((duty) => '- ' + duty)].join('\n')
                  case 'Removed':
                    return [`Removed role ${roleOf(project.roles, value.change.role)?.name ?? value.change.role} (version ${number})`,
                      value.change.why].join('\n')
                  default: {
                    const exhaustive: never = value.change
                    return exhaustive
                  }
                }
              }
              case 'Staffing': {
                const staff = value.staff.get(session.staff)
                return [`Applied staffing (version ${number})`, ...(staff
                  ? [`${staff.name} · ${staff.roles.join(', ')} · ${staff.model}`, staff.why]
                  : [])].join('\n')
              }
              case 'Settings':
                return `Applied settings (version ${number})\nretry limit ${value.retryLimit} · host wait ${value.hostWait} minutes`
              case 'Direction':
                return [`Applied direction ${value.name} (version ${number})`, value.brief].join('\n')
              case 'Contract':
                break
              default: {
                const exhaustive: never = value
                return exhaustive
              }
            }
          }
        }
        return 'Project work started.'
      }
      case 'Session': {
        const observed = 'observed' in event.input ? event.input.observed : undefined
        const reported = event.move === 'report' && event.input.usage._tag === 'Reported'
          ? event.input.usage.tokens : undefined
        const check = event.move === 'check' ? event.input.check._tag : undefined
        const phase = observed?._tag ?? (event.from === 'Starting' ? 'Live' : event.from ?? 'Live')
        const usage = reported ?? (observed && observed._tag !== 'Live' && observed.usage._tag === 'Reported'
          ? observed.usage.tokens : undefined)
        return `Session ${event.key} · ${phase}${usage === undefined ? '' : ` · ${usage} tokens`}` +
          `${check === undefined ? '' : ` · check ${check}`}.`
      }
      case 'Act': {
        const act = project.acts.get(event.key)
        return act ? relayedActWords(project, act) : `Relayed act ${event.key}.`
      }
      case 'Question': {
        const address = questionAddressText(event)
        if (event.from === null)
          return `Question ${address}\n${event.input.text}\n${questionAnswerWords(event.input.expects)}`
        if (event.move === 'drop') return `Dropped question ${address}\n${event.input.why}`
        return `Answer to ${address}\n${JSON.stringify(event.input.answer, null, 2)}`
      }
      case 'Proposal': {
        if (event.from === 'WaitingForOwner' && event.move === 'accept') {
          const proposal = project.proposals.get(event.key)
          if (proposal?.phase._tag === 'Accepted') {
            const { value } = proposal.subject
            const { number } = proposal.phase
            if (value._tag === 'Direction')
              return `Accepted direction ${value.name} (version ${number})\n${staffDirectionJson(value)}`
          }
        }
        if (event.move === 'sendBack')
          return `Proposal ${event.key} returned\n${event.from === 'Reviewing' ? reviewFindingsWords(event.input.findings).join('\n') : event.input.why}`
        if (event.from === 'Drafting' && event.move === 'submit') {
          const proposal = project.proposals.get(event.key)
          return proposal?.phase._tag === 'WaitingForOwner' && proposal.phase.review._tag === 'None'
            ? `Proposal ${event.key} submitted to the owner.`
            : `Proposal ${event.key} submitted for review.`
        }
        if (event.from === null && event.move === 'submit')
          return event.input.subject._tag === 'Contract'
            ? `Contract proposal ${event.key} submitted for parent ${event.input.subject.parent}.`
            : `Fix proposal ${event.key} submitted for task ${event.input.subject.task}.`
        if (event.from === 'Reviewing' && event.move === 'next') {
          const proposal = project.proposals.get(event.key)
          if (proposal?.phase._tag === 'Accepted' && proposal.subject.value._tag === 'Contract')
            return `Contract ${event.key} accepted (version ${proposal.phase.number})\n${proposal.subject.value.promises.map((promise) => '- ' + promise).join('\n')}`
        }
        if (event.move === 'accept') return `Proposal ${event.key} accepted.`
        if (event.move === 'release') return `Proposal ${event.key} returned to the review queue.`
        if (event.move === 'remove') return `Proposal ${event.key} removed.`
        return `Proposal ${event.key} assigned for review.`
      }
      case 'Task': {
        if (event.move === 'drop' && event.from === 'Dropped')
          return `Task ${event.key} drop settled · found ${event.input.found._tag}`
        if (event.move === 'stop') {
          const reason = event.input._tag === 'Budget' ? 'run budget spent' : 'dropped by sender'
          return `Task ${event.key} stop requested · ${reason} · ${event.input.why}`
        }
        if (event.move === 'drop' && event.from !== 'Raised') {
          const task = project.tasks.get(event.key)
          // A parent review drop asks its assigned reviewer to stop, so it is a request while the
          // task waits in Requested; when the reviewer's stop or the session's close already landed,
          // the task's later change number is the batch's record that the drop passed through
          // Requested. A leaf Reviewing drop records the drop itself, so its change number is the event's.
          const requested = task !== undefined &&
            (task.phase._tag === 'Requested' || (task.work._tag === 'Parent' &&
              task.phase._tag === 'Dropped' && Number(task.changedIn) > Number(event.number)))
          return `Task ${event.key} ${requested ? 'drop requested' : 'drop recorded'} · ${event.input.why}`
        }
        if (event.move === 'stopped') return `Task ${event.key} stop confirmed.`
        if (event.move === 'close') return `Task ${event.key} dropped after its assignment stopped.`
        if (event.move === 'split' || event.move === 'joinParts' || event.move === 'redistribute')
          return `Task ${event.key} partitioned · ${event.input.why}`
        if (event.from === null) {
          if (event.input._tag === 'Part') {
            const parent = parentOf(project, event.key)
            return parent ? `Task ${event.key} sent as part of ${parent.key}.` : `Task ${event.key} sent as a part.`
          }
          if (event.input._tag === 'Partition') return `Task ${event.key} opened with parts · ${event.input.partition.why}`
          return `Task ${event.key} sent · ${event.input.name}\n${event.input.brief}`
        }
        if (event.from === 'Split' && event.move === 'next')
          return `Task ${event.key} collected direct results: ${event.input.results.map(({ task, doneIn }) => `${task} (Done at ${doneIn})`).join(', ')}.`
        if (event.from === 'Done' && event.move === 'back') {
          const reason = event.input
          if (reason._tag === 'Recheck') return `Task ${event.key} reopened for changed guidance.`
          if (reason._tag === 'Reuse')
            return `Task ${event.key} returned to recheck ${reason.repaired} after its repair at ${reason.doneIn}.`
          if (reason._tag === 'BrokenPromise')
            return `Task ${event.key} returned for a broken promise · ${reason.promises.map(({ text }) => text).join('; ')}`
          return `Task ${event.key} returned by its parent’s review · ${reason.breaks.length} break(s).`
        }
        if (event.from === 'ReadyToReview' && event.move === 'recheck')
          return `Task ${event.key} recheck basis replaced by newer guidance.`
        if (event.from === 'Reviewing' && event.move === 'recheck')
          return `Task ${event.key} review replaced by newer guidance.`
        if (event.from === 'ReadyToReview') return [`Task ${event.key} ready for review`,
          ...event.input.outcomes.map(({ criterion, _tag, evidence }) => `${criterion.name} · ${_tag} · ${taskEvidenceWords(evidence)}`),
        ].join('\n')
        if (event.from === 'Raised') {
          switch (event.move) {
            case 'back': return `Task ${event.key} resent with a corrected summary and brief · ${event.input.why}`
            case 'assess': return `Task ${event.key} assessed · ${event.input.missed} · ${event.input.why}` +
              (event.input.missed === 'MovingArtifact' ? '\nWork from the artifact’s current state.' : '')
            case 'tryAgain': return `Task ${event.key} sent for its one automatic retry.`
            case 'takeAsIs': return `Task ${event.key} taken as is · ${event.input.why}`
            case 'addBudget': {
              const value = event.input.value
              const added = [
                value.tokens._tag === 'Limited' ? `+${value.tokens.max} tokens` : '',
                value.minutes._tag === 'Limited' ? `+${value.minutes.max}m` : '',
              ].filter((word) => word !== '').join(', ')
              return `Task ${event.key} budget extended · ${added}`
            }
            case 'drop': return `Task ${event.key} dropped · ${event.input.why}`
            case 'applyFix': return `Task ${event.key} sent under accepted fix ${event.input.proposal}.`
          }
        }
        if (event.move === 'release') return `Task ${event.key} returned to the review queue.`
        if (event.from === 'Reviewing' && event.move !== 'assign') {
          if (!('findings' in event.input)) return `Task ${event.key} review replaced by newer guidance.`
          const changes = event.move === 'back' ? 'returned'
            : event.move === 'raise' ? 'raised · ' + ('reason' in event.input ? event.input.reason : '') : 'accepted'
          return [`Task ${event.key} ${changes}`, ...reviewFindingsWords(event.input.findings)].join('\n')
        }
        if (event.move === 'raise') {
          const input = event.input
          const reason = '_tag' in input && input._tag === 'Budget' ? 'Budget'
            : '_tag' in input && input._tag === 'Brief' ? 'TooBig'
              : 'reason' in input ? input.reason : undefined
          const detail = '_tag' in input && (input._tag === 'Budget' || input._tag === 'Brief')
            ? [input.why]
            : 'evidence' in input ? input.evidence.map(taskEvidenceWords) : []
          return [`Task ${event.key} raised · ${reason ?? 'Review'}`, ...detail].join('\n')
        }
        if (event.move === 'restart') return `Task ${event.key} sent for a fresh attempt.`
        if (event.from === 'Working' && event.move === 'track') {
          const { kind, handle, status, previous } = event.input
          return `Task ${event.key} operation ${kind} ${handle} · ${status._tag}` +
            (previous._tag === 'Present' ? ` · retries ${previous.handle}` : '') +
            (status._tag === 'Failed' ? ' · ' + status.evidence.map(taskEvidenceWords).join('; ') : '')
        }
        return `Task ${event.key} assigned for review.`
      }
    }
  })()
  return Markdown.make(`${prefix} · ${words}`)
}

// ---- waits
// Why a task or a staff row waits, in one short label and one sentence that names who ends the
// wait: the party the task's own line owes and the subject that holds it. The page chip and
// `work wait` print the same words, so no journal-derived wait is silent (B30). A held command
// guard is an effects-layer transient, not a journal fact; it is refused rather than waited on.
export type WaitWords = Readonly<{
  readonly label: Of<typeof Name>
  readonly title: Of<typeof Words>
}>
const waitWords = (label: string, title: string): WaitWords =>
  ({ label: Name.make(label), title: Words.make(title) })

const partyWords = (party: Party): string => {
  switch (party) {
    case 'Assignee': return 'Its assignee'
    case 'Reviewer': return 'Its reviewer'
    case 'Sender': return 'Its sender'
    case 'Pipeline': return 'The pipeline'
    case 'Owner': return 'The owner'
    case 'Recipient': return 'Its recipient'
    case 'Proposer': return 'Its proposer'
    case 'Host': return 'The host'
    case 'Staff': return 'Its staff'
    case 'Engine': return 'The engine'
    case 'Anyone': return 'Anyone'
    case 'None': return 'Nobody'
  }
}

const staffName = (project: Project, key: Of<typeof StaffKey>): string =>
  staffByKey(project, key)?.name ?? key

// The moves that actually end a predecessor's hold. The phase-level duty is enough for a
// running part, but `Raised` and `Dropped` owe nobody in the line table even though other
// moves end the wait: the sender drops, splits or returns a raised part; the pipeline
// assesses or retries it; the owner takes it as is. A dropped predecessor can only be ended
// on the waiting task's own line or by its parent's re-split.
const predecessorEnding = (project: Project, task: Task, prior: Task): string => {
  if (observationWaits(project, task).includes(prior.key)) {
    const attempt = unsettledAttempt(prior)
    return `Wait for ${prior.name} (${prior.key}), whose attempt ${attempt ?? 1} was never observed. ` +
      (prior.phase._tag === 'Dropped'
        ? 'Its sender reports what it found and settles the drop.'
        : `The next assignee of ${task.name} (${task.key}) observes and reports it.`)
  }
  switch (prior.phase._tag) {
    case 'Raised':
      return `Wait for ${prior.name} (${prior.key}). Its sender drops, splits or returns it; ` +
        'the pipeline assesses or retries it; the engine applies a fix; the owner takes it as is.'
    case 'Dropped': {
      const parent = parentOf(project, task.key)
      return `Wait for ${prior.name} (${prior.key}), which is dropped. ` +
        `Its sender drops or splits this task${parent === undefined ? '' : `, or re-splits ${parent.key}`}.`
    }
    default: {
      const duty = taskDutyOf(project, prior)
      // No phase-level duty may surface as "Nobody": a Done or otherwise duty-free holder is
      // ended from the waiting task's own line or by the engine returning it.
      return duty === 'None'
        ? `Wait for ${prior.name} (${prior.key}). Its sender re-splits this task; the engine can return it.`
        : `Wait for ${prior.name} (${prior.key}). ${partyWords(duty)} ends it.`
    }
  }
}

const reasonWords = (project: Project, task: Task, reason: WaitReason): WaitWords | null => {
  switch (reason._tag) {
    case 'Ready': return null
    case 'Replaced': return waitWords('Replaced', 'A later partition replaced this task; no one owes a move.')
    case 'Predecessor': {
      const prior = project.tasks.get(reason.task)
      return waitWords('Predecessor', prior === undefined
        ? `Wait for ${reason.task}, which is not read yet.`
        : predecessorEnding(project, task, prior))
    }
    case 'Contract': {
      const parent = project.tasks.get(reason.parent)
      const writer = parent === undefined ? undefined : staffOf(project, taskRole(parent))
      return waitWords('Contract', parent === undefined
        ? `Wait for the contract of ${reason.parent}.`
        : `Wait for the contract of ${parent.name} (${reason.parent}). ` +
          (writer === undefined ? 'No staff serves its role.' : `${writer.name} writes it.`))
    }
    case 'ReviewQueue': return waitWords('Review queue',
      'Wait for review in the host queue. The host opens the review.')
    case 'Capacity': return waitWords('Capacity',
      `${staffName(project, reason.staff)} has no free subagent slot. Its running attempts and reviews end it.`)
    case 'Paused': return waitWords('Session paused',
      `The session of ${staffName(project, reason.staff)} is paused. A resume or an end moves it.`)
    case 'NoSession': return waitWords('No live session',
      `The owner launches ${staffName(project, reason.staff)}’s session.`)
    case 'Unsettled': return waitWords(`Attempt ${reason.attempt} unsettled`,
      `Attempt ${reason.attempt} of ${task.name} (${reason.task}) has no reported result. ` +
      (task.phase._tag === 'Dropped'
        ? 'Its sender reports what it found and settles the drop.'
        : 'Its next assignee observes and reports it.'))
    case 'Budget': return waitWords('Run budget',
      'The run spent its budget. The owner raises it, adds to it, takes the result as is, or drops the run.')
  }
}

// The page's task chip: the condition, and who ends it. The journal events let the budget
// wait read the run's spend exactly as the engine does.
export const waitReasonWords = (
  project: Project, task: Task, events?: readonly StoredEvent[],
): WaitWords | null => reasonWords(project, task, waitReason(project, task, events))

const staffReasonWords = (project: Project, staff: Staff, reason: StaffWaitReason): string => {
  switch (reason._tag) {
    case 'Ready': return ''
    case 'NoSession': return `The owner launches ${staffName(project, staff.key)}’s session.`
    case 'Paused': return 'Its session is paused and holds its work. A resume or an end moves it.'
    case 'Capacity': return 'Its subagent slots are full. Its running attempts and reviews end them.'
  }
}

// The page's staff chip: the row's own condition, and who ends it.
export const staffWaitWords = (project: Project, staff: Staff): WaitWords | null => {
  const reason = staffWaitReason(project, staff)
  switch (reason._tag) {
    case 'Ready': return null
    case 'NoSession': return waitWords('No session', staffReasonWords(project, staff, reason))
    case 'Paused': return waitWords('Session paused', staffReasonWords(project, staff, reason))
    case 'Capacity': return waitWords('Capacity', staffReasonWords(project, staff, reason))
  }
}

// A queue entry's place is its rank in the derived queue, never the raw event number that
// carries the order. The page and `work wait` both print this one place.
export const queuePosition = (index: number): string => String(index + 1)

// The caller's own work in the queue: a task whose role the caller serves, or a proposal the
// caller proposed. A row the caller only reviews is not its own work. The page and `work wait`
// share this one rule.
export const reviewQueueOwn = (
  project: Project, row: ReturnType<typeof reviewQueueRows>[number], you?: Staff,
): boolean => {
  if (you === undefined) return false
  if (row._tag === 'Task') return staffOf(project, taskRole(row.task))?.key === you.key
  const proposer = actorFor(project, row.proposal.proposer)
  return proposer !== undefined && sameActor(proposer, { _tag: 'Staff', key: you.key }) !== undefined
}

// The host's ordered review queue as one row per entry, carrying only ruled fields: the task
// with its role, or the proposal with its subject, plus the adjacent positions. The state and
// the detail text are derived at render, not stored on the row. The page and `work wait` share
// these rows; the rank is the row's index.
export const reviewQueueRows = (project: Project): readonly (
  | {
    readonly _tag: 'Task'
    readonly task: Task
    readonly role: Of<typeof RoleKey>
    readonly previous: Of<typeof EventNumber> | null
    readonly next: Of<typeof EventNumber> | null
  }
  | {
    readonly _tag: 'Proposal'
    readonly proposal: Proposal
    readonly subject: Of<typeof ProposalSubject>
    readonly previous: Of<typeof EventNumber> | null
    readonly next: Of<typeof EventNumber> | null
  }
)[] => hostReviewQueue(project).map((entry) =>
  entry._tag === 'Task'
    ? {
      _tag: 'Task' as const, task: entry.task, role: taskRole(entry.task),
      previous: entry.previous, next: entry.next,
    }
    : {
      _tag: 'Proposal' as const, proposal: entry.proposal, subject: entry.proposal.subject,
      previous: entry.previous, next: entry.next,
    })

export const reviewQueueState = (row: ReturnType<typeof reviewQueueRows>[number]): 'Running' | 'Waiting' => {
  const phase = row._tag === 'Task' ? row.task.phase : row.proposal.phase
  return phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' ? 'Running' : 'Waiting'
}

export const reviewQueueDetail = (
  project: Project, row: ReturnType<typeof reviewQueueRows>[number],
): Of<typeof Name> => row._tag === 'Task'
  ? roleOf(project.roles, row.role)?.name ?? Name.make(row.role)
  : Name.make(row.subject._tag)

// The same rows as one line each for `work wait`. The adjacent queue positions stay on the
// derived rows (B32), but the words show the rank and mark the caller's own work.
export const reviewQueueWords = (project: Project, you?: Staff): readonly Of<typeof Markdown>[] =>
  reviewQueueRows(project).map((row, index) => {
    const name = row._tag === 'Task' ? row.task.name : Name.make(`${row.proposal.subject.value._tag} proposal`)
    return Markdown.make(`${queuePosition(index)}. ${reviewQueueState(row)} · ${name} · ${reviewQueueDetail(project, row)}` +
      (reviewQueueOwn(project, row, you) ? ' · <- you' : ''))
  })

// The page server launches reviewers during work. When it is not answering, `work wait` and
// plain `work` say so in one line with the command that restarts it.
export const pageServerDownWords = (): Of<typeof Markdown> =>
  Markdown.make(guideText('pointer/PageDown'))

// The rows `work wait` prints when nothing is due for the session: every waiting task it owes
// or serves, then the host's ordered review queue and its own session condition. The page
// shows the same reasons per row and the same queue.
export const staffWaitingWords = (
  project: Project, staff: Staff, events?: readonly StoredEvent[],
): readonly Of<typeof Markdown>[] => {
  const rows = sessionWaits(project, staff, events).flatMap(({ task, reason }) => {
    const words = reasonWords(project, task, reason)
    return words === null ? [] : [`Waiting · ${task.name} (${task.key}) · ${words.label} · ${words.title}`]
  })
  const queue = reviewQueueWords(project, staff).map((row) => Markdown.make('Review queue · ' + row))
  const own = staffWaitReason(project, staff)
  return [...rows, ...queue, ...(own._tag === 'Ready' ? [] : [`This session · ${own._tag} · ${staffReasonWords(project, staff, own)}`])]
    .map((line) => Markdown.make(line))
}

// One staff member's check status: no pill when no check fact is recorded, Ready when every
// StaffCheck member is present, otherwise the recorded count of the derived total ("n of N
// checks"). The title names the total when ready or the open checks in derived order. The
// onboarding staff step and the project staff view render these same words in one component.
export const staffCheckStatusWords = (
  project: Project, events: readonly StoredEvent[], staff: Staff,
): {
  readonly label: Of<typeof Markdown>
  readonly title: Of<typeof Words>
  readonly state: 'ready' | 'partial'
} | null => {
  const facts = staffCheckFacts(project, events, staff)
  if (facts.length === 0) return null
  const total = staffCheckOrder.length
  if (facts.length === total) return {
    label: Markdown.make('Ready'),
    title: Words.make(`All ${total} checks recorded`),
    state: 'ready',
  }
  const open = staffCheckOpen(project, events, staff)
  return {
    label: Markdown.make(`${facts.length} of ${total} checks`),
    title: Words.make(`Open checks: ${open.map(({ _tag }) => _tag).join(', ')}`),
    state: 'partial',
  }
}

// The work page staff sidebar's owner-facing words (P8/W5). The page lays them out and owns
// no shown wording itself.
export const staffPanelLabel = 'Staff'
export const staffTitleEllipsis = '…'
export const staffWatchLabel = 'Watch'
export const staffThreadWords = 'In T3 Code, thread'
export const staffOpenThreadLabel = 'Open in T3 Code'
export const staffThreadSeparator = ' · '
export const staffSubagentWords = (model: string): string => `subagent · ${model}`
export const staffIdleWords = 'Waiting for work'
export const staffUsageUnreadableWords = "Usage can't be read for this staff member."
export const staffDownWords = (down: string): string => `⚠ ${down}`

// The host and owner waits warn about a staff member that is not answering: Quiet asks the
// host to check that staff; Gone says the pane or thread ended. One wording for every surface.
export const staffLivenessWarningWords = (name: string, state: StaffLiveness): string | undefined => {
  switch (state._tag) {
    case 'Waiting':
    case 'Active': return undefined
    case 'Quiet': return `Warning · ${name} is quiet. Check that staff.`
    case 'Gone': return `Warning · ${name} stops answering. Check the pane or thread.`
  }
}
// ---- lean top bar and projects page
export const workTopbarSeparator = '/'
export const workTopbarOnboardingTitle = 'Onboarding'
export const workTopbarAllTickets = 'All tickets'
export const workTopbarTicketGroupLabel = 'Show one ticket'
export const workTopbarSidebarLabel = (open: boolean): string =>
  `${open ? 'Hide' : 'Show'} the sidebar: finished tasks and display`
export const workTopbarFolderLabel = (folder: string): string =>
  `Browse the projects in ${folder}`

// The projects page: the folder heading, its one muted line, and the conditions outside the
// ready list. A card's link label names the project it opens, or that it is the current one.
export const projectProjectsHeading = (folder: string): string => `Projects in ${folder}`
export const projectProjectsIntro =
  'Every project here follows the same directions, roles and staff. Open one to see its work.'
export const projectProjectsLoading = 'Reading the projects in this folder…'
export const projectProjectsUnavailable = 'The projects in this folder could not be read.'
export const projectProjectsUnavailableWords = (problem: string): string =>
  problem.trim() === '' ? projectProjectsUnavailable : `${projectProjectsUnavailable} ${problem}`
export const projectProjectsEmpty = 'No projects are in this folder.'
export const projectCardLinkLabel = (name: string, current: boolean): string =>
  current ? `Current project ${name}` : `Open project ${name}`

// W9 cards show real names, not counts: the first few open tickets or owner waits, then
// "and N more". A project with no work says Nothing in progress (P26); no waits says Nothing
// needs you. The limits keep a card compact while the full lists stay in each project.
export const PROJECT_CARD_TICKET_LIMIT = 2
export const PROJECT_CARD_WAIT_LIMIT = 2
export const projectCardNothingInProgress = 'Nothing in progress'
export const projectCardNothingNeedsYou = 'Nothing needs you'
export const projectCardMoreWords = (count: number): string => `and ${count} more`

export const projectCardTicketWords = (tickets: readonly Of<typeof Name>[]): string => {
  if (tickets.length === 0) return projectCardNothingInProgress
  const visible = tickets.slice(0, PROJECT_CARD_TICKET_LIMIT).map(String)
  const hidden = tickets.length - visible.length
  return hidden > 0 ? [...visible, projectCardMoreWords(hidden)].join(', ') : visible.join(', ')
}

const waitKindWords = (kind: WaitKind): string => {
  switch (kind) {
    case 'System': return 'system problem'
    case 'Guidance': return 'guidance problem'
    case 'Question': return 'question'
    case 'Proposal': return 'proposal'
    case 'Activation': return 'activation'
  }
}

const questionKindWords = (question: Question): string => {
  switch (question.expects._tag) {
    case 'ShortAnswer': return 'short answer'
    case 'Markdown': return 'Markdown'
    case 'OneChoice': return 'one choice'
    case 'ManyChoices': return 'many choices'
    case 'Matrix': return 'matrix'
  }
}

// A proposal's value has its existing page title. A role edit or removal has no project on the
// card to resolve its role name, so it falls back to the role key as the waits view does.
const proposalTitleWords = (value: ProposalValue): string => {
  switch (value._tag) {
    case 'Direction': return `Direction · ${value.name}`
    case 'Role': {
      switch (value.change._tag) {
        case 'Added': return `Role · ${value.change.name}`
        case 'Edited': return `Role · ${String(value.change.role)}`
        case 'Removed': return `Removed role · ${String(value.change.role)}`
        default: {
          const exhaustive: never = value.change
          return exhaustive
        }
      }
    }
    case 'Staffing': return 'Staffing arrangement'
    case 'Settings': return 'Project settings'
    case 'Contract': return 'Contract'
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}

export const projectCardWaitWords = (wait: OwnerWait): string => {
  const kind = waitKindWords(waitKind(wait))
  switch (wait.subject._tag) {
    case 'Project': return `${kind} · Accept and activate the onboarding drafts`
    case 'Task': return `${kind} · ${wait.subject.task.name}`
    case 'Question': return `${kind} · ${wait.subject.question.text} (${questionKindWords(wait.subject.question)})`
    case 'Proposal': return `${kind} · ${proposalTitleWords(wait.subject.proposal.subject.value)}`
  }
}

export const projectCardWaitLines = (waits: readonly OwnerWait[]): readonly Of<typeof Words>[] => {
  if (waits.length === 0) return [Words.make(projectCardNothingNeedsYou)]
  const visible = waits.slice(0, PROJECT_CARD_WAIT_LIMIT)
    .map((wait) => Words.make(projectCardWaitWords(wait)))
  const hidden = waits.length - visible.length
  return hidden > 0 ? [...visible, Words.make(projectCardMoreWords(hidden))] : visible
}

// The work page's lost-connection banner words (P24): the page passes its stale moment
// formatted in the browser's local clock and owns no wording of its own.
export const connectionTimeWords = (at: number): string =>
  new Intl.DateTimeFormat(undefined, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(new Date(at))
export const connectionNotUpdatingWords = (time: string): string =>
  `Not updating since ${time} · retrying`
// ---- pipeline bar
// The pipeline bar's owner-facing wording: stages, cards, header, diff labels and lines.
// The page composes no shown string itself.
type PipelineKindTag = 'Direction' | 'Role' | 'Staffing'
type PipelineStageTag = 'Drafting' | 'Reviewing' | 'WaitingForOwner'
type PipelineRoleLike = Extract<
  Extract<ProposalValue, { readonly _tag: 'Role' }>['change'],
  { readonly _tag: 'Added' | 'Edited' }
>

export const pipelineHeadingWords = 'Pipeline'

export const pipelineStageWords = (stage: PipelineStageTag): string => {
  switch (stage) {
    case 'Drafting': return 'Drafting'
    case 'Reviewing': return 'Reviewing'
    case 'WaitingForOwner': return 'Waits for you'
  }
}

export const pipelineKindWords = (kind: PipelineKindTag): string => {
  switch (kind) {
    case 'Direction': return 'Direction'
    case 'Role': return 'Role'
    case 'Staffing': return 'Staffing'
    default: {
      const exhaustive: never = kind
      return exhaustive
    }
  }
}

export const pipelineHeaderParts = (changes: number, waits: number): {
  readonly heading: Of<typeof Words>
  readonly detail: Of<typeof Words>
  readonly words: Of<typeof Words>
} => {
  const change = `${changes} change${changes === 1 ? '' : 's'}`
  const wait = waits > 0 ? ` · ${waits} wait${waits === 1 ? '' : 's'} for you` : ''
  const detail = ` · ${change}${wait}`
  return { heading: Words.make(pipelineHeadingWords), detail: Words.make(detail),
    words: Words.make(`${pipelineHeadingWords}${detail}`) }
}
export const pipelineHeaderWords = (changes: number, waits: number): Of<typeof Words> =>
  pipelineHeaderParts(changes, waits).words

export const pipelineAuthorYouWords = (): Of<typeof Words> => Words.make('you')

export const pipelineRiskWords = (risk: Risk): string =>
  risk._tag === 'Major' ? `Major — ${risk.why}` : 'Minor'

export const pipelineKindRiskParts = (
  kind: PipelineKindTag, risk: string | undefined,
): { readonly kind: Of<typeof Words>; readonly separator: '' | ' · '; readonly risk: Of<typeof Words> | undefined } => ({
  kind: Words.make(pipelineKindWords(kind)),
  separator: risk === undefined ? '' : ' · ',
  risk: risk === undefined ? undefined : Words.make(risk),
})

export const pipelineByAuthorWords = (author: string): string => `by ${author}`

export const pipelineCardLabelWords = (
  kind: PipelineKindTag, title: string, author: string, risk: string | undefined = undefined,
): string => `${pipelineKindWords(kind)} · ${title} · ${pipelineByAuthorWords(author)}` +
  (risk === undefined ? '' : ` · ${risk}`)

export const pipelineOpenDiffWords = (label: string): string => `${label}. Open the change diff.`

export const pipelineStackAriaWords = (count: number, column: string): string =>
  `${count} changes in ${column}`
export const pipelineStackListAriaWords = (column: string): string => `Changes in ${column}`
export const pipelineStackSummaryWords = (
  cards: readonly {
    readonly title: string
    readonly kind: PipelineKindTag
    readonly author: string
  }[],
): string => cards.map((card) =>
  `${card.title} · ${pipelineKindWords(card.kind)}, by ${card.author}`).join('\n')
export const pipelineMoreWords = (count: number): string => `+${count} more`

export const pipelineEmptyStageWords = 'Nothing here'
export const pipelineModalWhyWords = 'Why'
export const pipelineModalChangeWords = 'The change'
export const pipelineNoChangeWords = 'No change to the accepted guidance.'
export const pipelineDiffMarkedWords = (kind: 'add' | 'remove', text: string): string =>
  kind === 'add' ? `+ ${text}` : `− ${text}`

export const pipelineDiffLabels = {
  name: 'Name',
  summary: 'Summary',
  brief: 'Brief',
  source: 'Source',
  label: 'Label',
  role: 'Role',
  icon: 'Icon',
  introduction: 'Introduction',
  duty: 'Duty',
  staffName: 'Staff name',
  staff: 'Staff',
  model: 'Model',
  roles: 'Roles',
  launch: 'Launch',
  subagents: 'Subagents',
  subscription: 'Subscription',
  checks: 'Checks',
  why: 'Why',
} as const

export const pipelineDiffFieldWords = (label: string, value: string): Of<typeof Words> =>
  Words.make(`${label}: ${value}`)
export const pipelineDiffPointLabelWords = (label: string): string => `${label} point`
export const pipelineDiffPointWords = (label: string, point: string): Of<typeof Words> =>
  pipelineDiffFieldWords(pipelineDiffPointLabelWords(label), point)

export const pipelineStandardFieldLabelWords = (
  name: string, field: 'summary' | 'brief' | 'scope',
): string => {
  switch (field) {
    case 'summary': return `Standard ${name} summary`
    case 'brief': return `Standard ${name} brief`
    case 'scope': return `Standard ${name} scope`
  }
}

export const pipelineRoleNameWords = (project: Project, key: Of<typeof RoleKey>): string => {
  const role = roleOf(project.roles, key)
  return role === undefined ? String(key) : String(role.name)
}

export const pipelineRoleHeadingWords = (project: Project, value: PipelineRoleLike): string => {
  switch (value._tag) {
    case 'Added': return String(value.name)
    case 'Edited': return pipelineRoleNameWords(project, value.role)
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}

export const pipelineRoleListWords = (
  project: Project, roles: readonly Of<typeof RoleKey>[],
): string => roles.map((role) => pipelineRoleNameWords(project, role)).join(', ')

export const pipelineScopeWords = (
  project: Project, scope: Direction['standards'][number]['scope'],
): string => scope._tag === 'Everywhere'
  ? 'Everywhere'
  : [
    `role ${scope.role._tag === 'Anyone' ? 'anyone' : pipelineRoleNameWords(project, scope.role.key)}`,
    ...scope.labels.map((label) => `${label.name}=${label.value}`),
  ].join(' · ')

export const pipelineWhereWords = (where: Direction['stages'][number]['where']): string =>
  where._tag === 'Project'
    ? 'in the project'
    : where._tag === 'File'
      ? String(where.file)
      : `${where.file}:${where.lines.first}–${where.lines.last}`

export const pipelineQuotePlaceWords = (quote: {
  readonly file: unknown
  readonly lines: { readonly first: unknown; readonly last: unknown }
}): string => `${quote.file}:${quote.lines.first}–${quote.lines.last}`

export const pipelineRuleLineWords = (
  standardName: string, rule: Direction['standards'][number]['rules'][number],
): Of<typeof Words> => {
  const verification = rule.verification._tag === 'Command'
    ? `command ${rule.verification.text}`
    : `prompt ${rule.verification.question} (${pipelineQuotePlaceWords(rule.verification.source)}: ${rule.verification.source.text})`
  const example = (item: Direction['standards'][number]['rules'][number]['examples']['holds'][number]): string =>
    item._tag === 'Quote' ? `${pipelineQuotePlaceWords(item)} ${item.text}` : String(item.text)
  const holds = rule.examples.holds.map(example).join(' | ')
  const breaks = rule.examples.breaks.map(example).join(' | ')
  const known = rule.knownBreaks.length === 0
    ? ''
    : ` · known breaks: ${rule.knownBreaks.map((quote) => `${pipelineQuotePlaceWords(quote)} ${quote.text}`).join(' | ')}`
  return Words.make(`Rule: ${standardName} / ${rule.name} · ${rule.brief} · ${verification} · holds: ${holds} · breaks: ${breaks}${known}`)
}

export const pipelineArtifactLineWords = (artifact: Direction['artifacts'][number]): Of<typeof Words> =>
  Words.make(`Artifact: ${artifact.name} · ${artifact.access} · ${artifact.count} · ${artifact.brief}`)

export const pipelineStageLineWords = (
  project: Project, stage: Direction['stages'][number],
): Of<typeof Words> =>
  Words.make(`Stage: ${stage.name} · role ${pipelineRoleNameWords(project, stage.role)} · ${stage.brief} · ${pipelineWhereWords(stage.where)}`)

export const pipelineRelationLineWords = (relation: Direction['relations'][number]): Of<typeof Words> =>
  Words.make(`Relation: ${relation.name} · ${relation.from} → ${relation.to} · ${relation.kind} · ` +
    `${summaryWords(relation.summary)} · hands over: ${relation.handsOver} · expects back: ${relation.expectsBack}`)

export const pipelineStandardLineWords = (
  project: Project, standard: Direction['standards'][number],
): Of<typeof Words> =>
  Words.make(`Standard: ${standard.name} · ${summaryWords(standard.summary)} · brief: ${standard.brief} · ` +
    `scope: ${pipelineScopeWords(project, standard.scope)}`)

export const pipelineSourceValueWords = (source: Direction['source']): string =>
  source._tag === 'Local'
    ? 'Local'
    : `Company · ${source.repository} · ${source.commit} · ${source.folder}`

export const pipelineStaffFieldLabelWords = (field: string, name: string): string =>
  `${field} (${name})`

export const pipelineCheckListWords = (checks: readonly { readonly _tag: string }[]): string =>
  checks.map((check) => check._tag).join(', ')

export const pipelineSubscriptionLabelWords = (
  plan: Pick<StaffingPlan, 'subscriptions'> | undefined, key: Subscription['key'],
): string => {
  const subscription = plan?.subscriptions.get(key)
  return subscription === undefined ? String(key) : `${subscription.plan} · ${subscription.account}`
}

export const pipelineSubscriptionLineWords = (
  subscription: Subscription, estimate: string,
): Of<typeof Words> => {
  const sessions = subscription.sessions._tag === 'Limited'
    ? `${subscription.sessions.max} sessions`
    : 'Unlimited sessions'
  return Words.make(`${pipelineDiffLabels.subscription}: ${subscription.key} · ${subscription.plan} · ${subscription.account} · ` +
    `window ${subscription.usageWindow} minutes · ${sessions} · estimate ${estimate}`)
}

export const pipelineStaffAllLines = (
  project: Project,
  plan: Pick<StaffingPlan, 'subscriptions'>,
  member: Staff,
  subagents: string,
): readonly Of<typeof Words>[] => {
  const label = (field: string) => pipelineStaffFieldLabelWords(field, String(member.name))
  return [
    pipelineDiffFieldWords(pipelineDiffLabels.staff, String(member.name)),
    pipelineDiffFieldWords(label(pipelineDiffLabels.model), String(member.model)),
    pipelineDiffFieldWords(label(pipelineDiffLabels.roles), pipelineRoleListWords(project, member.roles)),
    pipelineDiffFieldWords(label(pipelineDiffLabels.launch), String(member.launch)),
    pipelineDiffFieldWords(label(staffInstructionLabel), staffInstructionWords(member)),
    pipelineDiffFieldWords(label(pipelineDiffLabels.subagents), subagents),
    pipelineDiffFieldWords(label(pipelineDiffLabels.subscription), pipelineSubscriptionLabelWords(plan, member.subscription)),
    pipelineDiffFieldWords(label(pipelineDiffLabels.checks), pipelineCheckListWords(member.checks)),
    pipelineDiffFieldWords(label(pipelineDiffLabels.why), String(member.why)),
  ]
}

// ---- sidebar
// The left sidebar's owner-facing wording: finished tasks and display settings.
export const sidebarHeadingWords = 'Finished tasks and display'
export const sidebarCloseWords = 'Close'
export const sidebarFinishedHeadingWords = 'Finished tasks'
export const sidebarFinishedEmptyWords = 'Nothing finished yet.'
export const sidebarOlderWorkWords = 'Older work: ask the host'
export const sidebarDisplayHeadingWords = 'Display'
export const sidebarDisplayNoteWords = 'How this page looks and sounds in this browser only.'
export const sidebarThemeLabelWords = 'Theme'
export const sidebarAnimationLabelWords = 'Animation'
export const sidebarAnimationNoteWords = 'Moving work, glowing warnings, fading cards.'
export const sidebarSoundLabelWords = 'Sound on alerts'
export const sidebarSoundNoteWords = 'Plays a chime for the events you pick below.'
export const sidebarAlertEventsLegendWords = 'Which events chime'
export const sidebarTestSoundWords = 'Play the alert sound'

export const sidebarThemeOptions = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
] as const satisfies readonly {
  readonly value: 'system' | 'light' | 'dark'
  readonly label: string
}[]

export const sidebarAlertEventWords = {
  you: 'Something waits for you',
  down: 'A staff member stops answering',
  raise: 'A task is raised',
  ticket: 'A ticket is finished',
} as const satisfies Readonly<Record<'you' | 'down' | 'raise' | 'ticket', string>>

export const finishedTimeWords = (at: number): string =>
  new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))

export const finishedTaskLineWords = (ticketTitle: string, at: number): string =>
  `${ticketTitle} · ${finishedTimeWords(at)}`
// ---- task view
// The task view modal's owner-facing words. The app only draws these; no shown string or raw
// tag lives in adapters/web/app/task-view.ts.
export const taskViewLabels = {
  raisedWarning: 'Raised warning',
  raised: '⚠ Raised',
  separator: ' · ',
  summary: 'Summary',
  parts: 'Parts',
  carried: 'carried',
  history: 'History',
} as const

const taskPhaseWords = (phase: TaskPhase['_tag']): string => {
  switch (phase) {
    case 'Sent': return 'Sent'
    case 'Working': return 'Working'
    case 'ReadyToReview': return 'Ready to review'
    case 'Reviewing': return 'Reviewing'
    case 'Done': return 'Done'
    case 'Split': return 'Split'
    case 'Raised': return 'Raised'
    case 'Requested': return 'Requested'
    case 'Dropped': return 'Dropped'
  }
}

export const taskStateWords = (phase: Task['phase']): string => taskPhaseWords(phase._tag)

export const taskPartStateWords = (task: Task | undefined): string =>
  task === undefined ? 'Missing' : taskStateWords(task.phase)

export const taskWhoRoleWords = (
  project: Project, roleKey: Of<typeof RoleKey>, guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): string => {
  const roleName = roleOf(project.roles, roleKey)?.name ?? roleKey
  const staff = staffOf(project, roleKey, guidance)
  return `${roleName} · ${staff ? staff.name : 'unassigned'}`
}

// P29: the one line a rechecked task carries, naming what changed: criteria first, then a
// removed artifact, then the direction version fallback. The facts come from recheckChange.
export const recheckingWords = (project: Project, task: Task): string | undefined => {
  const change = recheckChange(task)
  if (change === undefined) return undefined
  const criteria = [...new Set([...change.changed, ...change.removed]
    .map((criterion) => taskCriterionWords(project, task, criterion)))]
  if (criteria.length > 0) return `Rechecking · ${criteria.join(', ')}`
  if (change.removedArtifacts.length > 0)
    return `Rechecking · artifact ${change.removedArtifacts.map(({ name }) => String(name)).join(', ')}`
  return `Rechecking · direction version ${change.direction.number}`
}

// The fix wording available for a raised task, from the engine's own fix duty and pending
// proposal, never a second wording of the raise itself.
export const taskFixWords = (project: Project, task: Task): string | undefined => {
  if (task.phase._tag !== 'Raised') return undefined
  const proposal = pendingFix(project, task.key)
  if (proposal) {
    return `Fix proposal · ${proposalStateWords(proposal)}` +
      (proposal.phase._tag === 'WaitingForOwner' ? ' · waits for you' : '')
  }
  const duty = fixDuty(project, task)
  if (duty === 'Assess') return 'The pipeline is assessing the raise.'
  if (duty === 'DraftFix') return 'The pipeline is drafting a fix.'
  if (duty === 'TryAgain') return 'The task is sent for its one automatic retry.'
  if (task.phase.cause._tag === 'Work' && task.phase.fix._tag === 'Unassessed')
    return 'The fix is not assessed yet.'
  return undefined
}

// P20: who must act on a raised task, from the one derived waiter (W3).
export const taskRaisedWaitsWords = (project: Project, task: Task): string | undefined => {
  if (task.phase._tag !== 'Raised') return undefined
  const waiter = raisedWaiter(project, task)
  if (waiter === null) return undefined
  return waiter._tag === 'Human'
    ? 'Waits for you'
    : `Waits for ${roleOf(project.roles, waiter.key)?.name ?? waiter.key}`
}

const raisedHistoryReasonWords = (event: TaskEvent): string => {
  const input = event.input
  if ('reason' in input && typeof input.reason === 'string') {
    switch (input.reason) {
      case 'Tries': return 'tries ran out'
      case 'Misses': return 'missed the rule'
      case 'NoRule': return 'no rule'
      case 'TooBig': return 'too big'
      case 'WrongTask': return 'wrong task'
      case 'Interference': return 'interference'
      case 'ContractWrong': return 'broken contract promise'
      default: return 'review'
    }
  }
  if ('_tag' in input && input._tag === 'Budget') return 'budget spent'
  if ('_tag' in input && input._tag === 'Brief') return 'too big'
  return 'review'
}

const foundTagWords = (tag: 'None' | 'Finished' | 'NotStarted' | 'Partly'): string | undefined => {
  switch (tag) {
    case 'None': return undefined
    case 'Finished': return 'finished'
    case 'NotStarted': return 'not started'
    case 'Partly': return 'partly done'
  }
}

const missedWords = (missed: 'Staff' | 'Guidance' | 'MovingArtifact'): string => {
  switch (missed) {
    case 'Staff': return 'the staff missed it'
    case 'Guidance': return 'the guidance missed it'
    case 'MovingArtifact': return 'the artifact moved under the work'
  }
}

const operationStatusWords = (status: 'NotStarted' | 'Running' | 'Succeeded' | 'Failed'): string => {
  switch (status) {
    case 'NotStarted': return 'not started'
    case 'Running': return 'running'
    case 'Succeeded': return 'succeeded'
    case 'Failed': return 'failed'
  }
}

// One task line event in owner-facing words; never a raw phase, found or status tag.
export const taskEventWords = (event: TaskEvent, to: TaskPhase['_tag']): string => {
  const from = event.from
  switch (event.move) {
    case 'open': {
      if (event.input._tag === 'Partition')
        return `Split into ${event.input.partition.parts.length} part${event.input.partition.parts.length === 1 ? '' : 's'}`
      if (event.input._tag === 'Part') return 'Sent as a part'
      return 'Sent'
    }
    case 'split':
      return from === 'Split' ? 'Split into new parts' : 'Split into parts'
    case 'joinParts': return 'Parts joined'
    case 'redistribute': return 'Parts redistributed'
    case 'next':
      if (from === 'Sent') return 'Started'
      if (from === 'Working') return 'Reported for review'
      if (from === 'ReadyToReview') return 'Review started'
      if (from === 'Split') return 'Collected part results'
      if (from === 'Reviewing') return 'Done · passed review'
      return taskPhaseWords(to)
    case 'drop': {
      if (from === 'Dropped') {
        const found = 'found' in event.input ? foundTagWords(event.input.found._tag) : undefined
        return found === undefined ? 'Drop settled' : `Drop settled · found ${found}`
      }
      return to === 'Requested' ? 'Drop requested' : 'Dropped'
    }
    case 'stop':
      return 'Stop requested · ' + ('_tag' in event.input && event.input._tag === 'Budget'
        ? 'run budget spent' : 'dropped by sender')
    case 'raise':
      return `Raised · ${raisedHistoryReasonWords(event)}`
    case 'track':
      return `Tracked operation · ${operationStatusWords(event.input.status._tag)}`
    case 'restart': return 'Restarted'
    case 'assign': return 'Review assigned'
    case 'release': return 'Review released'
    case 'recheck': return 'Recheck opened · newer guidance'
    case 'back': {
      if (from === 'Raised') return 'Returned with a corrected brief'
      if (from === 'Done') {
        const reason = event.input._tag
        if (reason === 'Recheck') return 'Reopened · rechecking'
        if (reason === 'Reuse') return `Reopened · recheck ${event.input.repaired}`
        if (reason === 'BrokenPromise') return 'Reopened · broken promise'
        return 'Reopened · review breaks'
      }
      return 'Returned for changes'
    }
    case 'assess':
      return `Assessed · ${missedWords(event.input.missed)}`
    case 'tryAgain': return 'Retried once'
    case 'applyFix': return 'Fix applied'
    case 'addBudget': return 'Budget extended'
    case 'takeAsIs': return 'Done · taken as is'
    case 'stopped':
      return to === 'Raised' ? 'Stop confirmed · raised'
        : to === 'Dropped' ? 'Stop confirmed · dropped' : 'Stop confirmed'
    case 'close': return 'Dropped after stop'
  }
}

export const historyTimeWords = (at: Of<typeof Timestamp>): string => {
  const date = new Date(at.epochMilliseconds)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

export { taskProblemWords } from '../../core/derived/project/owner-waits.ts'

// ---- staff usage bar (P8/W6/X2)
// The staff card's live quota words: the shortest window's percent and reset line, and every
// reported window in the hover/focus title, with reset instants formatted in the local clock.
export const usageWindowWords = (usageWindow: number): string => {
  if (usageWindow >= 1440 && usageWindow % 1440 === 0) return `${usageWindow / 1440}-day`
  if (usageWindow >= 60 && usageWindow % 60 === 0) return `${usageWindow / 60}-hour`
  return `${usageWindow}-minute`
}

export const usagePercentWords = (percent: number): string => `${percent}%`

export const usageLineWords = (percent: number, usageWindow: number): string =>
  `${usagePercentWords(percent)} of ${usageWindowWords(usageWindow)} limit`

export const usageResetTimeWords = (at: Of<typeof Timestamp>): string => historyTimeWords(at)

export const usageResetWords = (at: Of<typeof Timestamp>): string =>
  `resets ${usageResetTimeWords(at)}`

export const usageWindowLineWords = (
  percent: number, usageWindow: number, resetsAt: Of<typeof Timestamp>,
): string => `${usageLineWords(percent, usageWindow)} · ${usageResetWords(resetsAt)}`

export const usageWindowsWords = (lines: readonly string[]): string => lines.join('\n')

// ---- live workflow canvas
// The canvas draws role cards, relation lines, task cards, queues and stacks and owns no shown
// wording itself. These are its owner-facing labels, summaries, stack lists and zoom controls.
export const workCanvasDiagramLabel =
  'Live workflow: each role with the task it works on and the tasks queued on the lines into it'
export const workCanvasZoomGroupLabel = 'Zoom'
export const workCanvasZoomInText = '+'
export const workCanvasZoomInLabel = 'Zoom in'
export const workCanvasZoomOutText = '−'
export const workCanvasZoomOutLabel = 'Zoom out'
export const workCanvasFitText = 'Fit'
export const workCanvasFitLabel = 'Fit the whole workflow'
export const workCanvasNeedsStaffWords = 'Needs staff'
export const workCanvasStaffLabelWords = (model: string, subagent: boolean): string =>
  `${model}${subagent ? ' (subagent)' : ''}`
export const workCanvasRoleFallbackSummary = (): Summary => Summary.make({
  lead: Words.make('No role summary yet.'),
  points: [Words.make('The host has not given this role an owner-facing summary.')],
})
export const workCanvasRoleAriaWords = (roleName: string, staffLabel: string): string =>
  `Role ${roleName}, ${staffLabel}`
export const workCanvasRelationKindWords = (kind: 'Delegation' | 'Completion'): string =>
  kind === 'Delegation' ? 'Delegation' : 'Completion'
export const workCanvasRelationAriaWords = (
  name: string, kind: 'Delegation' | 'Completion', fromName: string, toName: string,
): string => `Relation ${name} (${workCanvasRelationKindWords(kind)}): ${fromName} to ${toName}`
export const workCanvasRoleTipTitleWords = (roleName: string): string => `Role · ${roleName}`
export const workCanvasRelationTipTitleWords = (relationName: string): string => `Relation · ${relationName}`
export const workCanvasTaskTipTitleWords = (state: string): string => `Task · ${state}`
export const workCanvasTaskTipMetaWords = (ticket: string, role: string): string => `${ticket} · ${role}`
export const workCanvasTaskAriaWords = (title: string, state: string): string => `${title}, ${state}`
export const workCanvasRoleHereWords = (count: number): string =>
  count === 0 ? 'Idle' : `${count} task${count === 1 ? '' : 's'} here`
export const workCanvasLineQueuedWords = (count: number): string | undefined =>
  count === 0 ? undefined : `${count} task${count === 1 ? '' : 's'} queued`
export const workCanvasWorkingStackWords = (count: number): string => `${count} working`
export const workCanvasWaitingStackWords = (count: number): string => `${count} waiting`
export const workCanvasQueuedMoreWords = (count: number): string => `+${count} more queued`
export const workCanvasWorkingStackAriaWords = (count: number): string => `${count} working tasks`
export const workCanvasWaitingStackAriaWords = (count: number): string => `${count} waiting tasks`
export const workCanvasQueuedStackAriaWords = (count: number): string => `${count} more tasks queued`
export const workCanvasStackTipTitleWords = (kind: 'working' | 'waiting' | 'queued', count: number): string =>
  kind === 'working' ? workCanvasWorkingStackWords(count)
    : kind === 'waiting' ? workCanvasWaitingStackWords(count)
      : `${count} queued`
export const workCanvasStackTipItemWords = (title: string, ticket: string): string => `${title} · ${ticket}`
export const workCanvasWaitsForWords = (roleName: string | null): string =>
  roleName === null ? 'Waits for you' : `Waits for ${roleName}`
export const workCanvasRemovedRoleWords = (count: number): string =>
  `Removed · finishing ${count} task${count === 1 ? '' : 's'}`
export const workCanvasRaisedStateWords = (state: string): string => `⚠ ${state}`
export const workCanvasTruncateWords = (text: string, max: number): string => {
  const chars = Array.from(text)
  return chars.length <= max ? text : chars.slice(0, Math.max(1, max - 1)).join('') + '…'
}

// ---- work page shell
// The stacked-tasks modal and the staff card's liveness warning. The shell composes no shown
// wording itself; Quiet asks the owner to check that staff and Gone says it stops answering.
export const taskStackModalTitleWords = (count: number): string =>
  count === 1 ? '1 task waiting' : `${count} tasks waiting`
export const taskStackListWords = 'Tasks in this stack'
export const staffLivenessCardWords = (state: StaffLiveness): string | undefined => {
  switch (state._tag) {
    case 'Waiting':
    case 'Active': return undefined
    case 'Quiet': return `Quiet since ${historyTimeWords(state.since)} · check that staff`
    case 'Gone': return `Stops answering since ${historyTimeWords(state.since)} · check the pane or thread`
  }
}

// The relayed act effect lines: every accept, split, drop, back, answer, role, settings or
// budget act reads its exact effect from these functions. The CLI and the page share them.
const taskLabel = (project: Project, key: Of<typeof TaskKey>) => project.tasks.get(key)?.name ?? key
const roleLabel = (project: Project, key: Of<typeof RoleKey>) => roleOf(project.roles, key)?.name ?? key

const evidenceWords = (evidence: Of<typeof Evidence>): string => {
  const source = evidence.source._tag === 'Part' ? ` (from ${evidence.source.task} at ${evidence.source.doneIn})`
    : evidence.source._tag === 'Artifact' ? ` · artifact ${evidence.source.name}` : ''
  const words = evidence.observed._tag === 'CommandOutput'
    ? `${evidence.observed.command.text} · exit ${evidence.observed.exit} · ${evidence.observed.stdout}${evidence.observed.stderr ? ' · ' + evidence.observed.stderr : ''}${source}`
    : `${evidence.observed.file}:${evidence.observed.lines.first}–${evidence.observed.lines.last} · ${evidence.observed.text}${source}`
  // A command's captured output is not a Markdown word; the journal's NUL filter still holds.
  return words.replaceAll('\0', '')
}

// A summary as its Pyramid-order lines: the lead sentence, then each supporting point.
const summaryEffectLines = (summary: Summary): readonly Of<typeof Markdown>[] => [
  Markdown.make(summary.lead),
  ...summary.points.map((point) => Markdown.make('- ' + point)),
]

const orderWords = (order: PartitionDraft['parts'][number]['order'], taskName: (key: Of<typeof TaskKey>) => string) =>
  order._tag === 'Independent' ? 'Independent'
    : order._tag === 'Parallel' ? 'Parallel'
      : `Serial · after ${order.after.map(taskName).join(', ')} · needs ${order.needs}`

// Every part of the proposed split, with its own summary, stage, order and why, so the owner's
// yes is a yes to the work the parts will do and not only to the count. The second argument may
// be the task-name resolver (or a legacy role resolver, ignored now that a part names its stage).
export const splitEffectLines = (
  partition: PartitionDraft,
  taskNameOrRoleName: ((key: Of<typeof TaskKey>) => string) | ((key: Of<typeof RoleKey>) => string),
  taskNameMaybe?: (key: Of<typeof TaskKey>) => string,
): readonly Of<typeof Markdown>[] => {
  const taskName = taskNameMaybe ?? taskNameOrRoleName as (key: Of<typeof TaskKey>) => string
  return [
    Markdown.make(`Why split: ${partition.why}`),
    Markdown.make(`Fits the review: ${partition.reviewFit}`),
    ...partition.parts.map((part, index) => Markdown.make(
      `${index + 1}. ${part.name} · ${part.stage} · ${orderWords(part.order, taskName)} · summary: ${summaryWords(part.summary)} · why: ${part.why}`)),
  ]
}

// A drop carries the finding the sender looked at; the owner sees the tag and the observation,
// not only the reason the sender typed.
export const dropEffectLines = (
  taskName: string,
  move: Extract<ActMove, { _tag: 'Drop' }>,
): readonly Of<typeof Markdown>[] => [
  Markdown.make(`Drop ${taskName}: ${move.why}`),
  ...(move.found._tag === 'None'
    ? [Markdown.make('Found: no finding reported.')]
    : [Markdown.make(`Found: ${move.found._tag} · ${move.found.evidence.map(evidenceWords).join('; ')}`)]),
]

export const backEffectLines = (
  taskName: string,
  move: Extract<ActMove, { _tag: 'Back' }>,
): readonly Of<typeof Markdown>[] => [
  Markdown.make(`Back ${taskName} to a corrected brief.`),
  Markdown.make('New summary:'),
  ...summaryEffectLines(move.summary),
  Markdown.make(`Why: ${move.why}`),
]

const questionFor = (project: Project, move: Extract<ActMove, { _tag: 'Answer' }>) => {
  switch (move.owner._tag) {
    case 'Project': return project.questions.get(move.key)
    case 'Task': return project.tasks.get(move.owner.key)?.questions.get(move.key)
    case 'Proposal': return project.proposals.get(move.owner.key)?.questions.get(move.key)
  }
}

// The answer text as the journal carries it, with choice and matrix indexes named by the
// question's own option labels.
export const answerEffectLines = (
  project: Project,
  move: Extract<ActMove, { _tag: 'Answer' }>,
): readonly Of<typeof Markdown>[] => {
  const expects = questionFor(project, move)?.expects
  const choice = (index: number) => expects?._tag === 'OneChoice' || expects?._tag === 'ManyChoices'
    ? expects.options[index] ?? String(index) : String(index)
  const answer = move.answer
  switch (answer._tag) {
    case 'ShortAnswer':
    case 'Markdown': return [Markdown.make(`Answer: ${answer.text}`)]
    case 'OneChoice': return [Markdown.make(`Answer: ${choice(answer.picked)}`)]
    case 'ManyChoices': return [Markdown.make(`Answer: ${answer.picked.map(choice).join(', ')}`)]
    case 'Matrix': {
      const rows = expects?._tag === 'Matrix' ? expects.rows : undefined
      const columns = expects?._tag === 'Matrix' ? expects.columns : undefined
      return answer.cells.map((cell, index) => Markdown.make(
        `${rows?.[index] ?? `Row ${index + 1}`}: ${columns?.[cell] ?? cell}`))
    }
  }
}

// A role proposal names its change: an added role's name and duties, an edited role's
// responsibilities, or a removed role and why.
export const roleEffectLines = (
  value: Extract<ProposalValue, { _tag: 'Role' }>,
  project?: Project,
): readonly Of<typeof Markdown>[] => {
  const label = (key: Of<typeof RoleKey>) => project ? roleLabel(project, key) : key
  switch (value.change._tag) {
    case 'Added': return [
      Markdown.make(`Accept the role ${value.change.name}`),
      Markdown.make(`Icon · ${value.change.icon}`),
      ...summaryEffectLines(value.change.summary),
      Markdown.make(value.change.introduction),
      ...value.change.duties.map((duty) => Markdown.make('- ' + duty)),
    ]
    case 'Edited': return [
      Markdown.make(`Accept the responsibility of ${label(value.change.role)}`),
      Markdown.make(`Icon · ${value.change.icon}`),
      ...summaryEffectLines(value.change.summary),
      Markdown.make(value.change.introduction),
      ...value.change.duties.map((duty) => Markdown.make('- ' + duty)),
    ]
    case 'Removed': return [
      Markdown.make(`Accept the removal of ${label(value.change.role)}`),
      Markdown.make(`Why: ${value.change.why}`),
    ]
    default: {
      const exhaustive: never = value.change
      return exhaustive
    }
  }
}

// Accept names the exact subject and value the proposal carries: a direction's summary and stages, a
// role change, a contract's promises, the staffing plan or project settings.
export const acceptEffectLines = (
  project: Project,
  move: Extract<ActMove, { _tag: 'Accept' }>,
): readonly Of<typeof Markdown>[] => {
  const proposal = project.proposals.get(move.proposal)
  if (!proposal) return [Markdown.make(`Accept proposal ${move.proposal}: the proposal is not in the journal.`)]
  const value = proposal.subject.value
  switch (value._tag) {
    case 'Direction': return [
      Markdown.make(`Accept the direction ${value.name}`),
      ...summaryEffectLines(value.summary),
      ...value.stages.map((stage) => Markdown.make(
        `Stage ${stage.name} · ${roleLabel(project, stage.role)} · ${stage.brief}`)),
    ]
    case 'Role': return roleEffectLines(value, project)
    case 'Contract': return [
      Markdown.make(`Accept the contract with ${value.promises.length} promise${value.promises.length === 1 ? '' : 's'}`),
      ...value.promises.map((promise) => Markdown.make('- ' + promise)),
      ...(value.basis._tag === 'Present'
        ? [Markdown.make(`Pinned basis: ${contractBasisWords(project, value.basis)}`)] : []),
    ]
    case 'Staffing': return [
      Markdown.make('Accept the staffing arrangement'),
      ...[...value.staff.values()].map((staff) => Markdown.make(
        `${staff.name} · ${staff.model} · ${staff.roles.map((key) => roleLabel(project, key)).join(', ')}`)),
    ]
    case 'Settings': return [
      Markdown.make('Accept the project settings'),
      Markdown.make(`Retry limit · ${value.retryLimit}`),
      Markdown.make(`Host wait · ${value.hostWait} minutes`),
    ]
    default: {
      const exhaustive: never = value
      return exhaustive
    }
  }
}

const actBudgetWords = (value: Budget): string => [
  value.tokens._tag === 'Limited' ? `${value.tokens.max} tokens` : 'unlimited tokens',
  value.minutes._tag === 'Limited' ? `${value.minutes.max} minutes` : 'unlimited minutes',
].join(' · ')

export const actEffectLines = (project: Project, move: Of<typeof ActMove>): readonly Of<typeof Markdown>[] => {
  switch (move._tag) {
    case 'Answer': return answerEffectLines(project, move)
    case 'SendBack': return [Markdown.make(`Send the proposal ${move.proposal} back: ${move.why}`)]
    case 'Back': return backEffectLines(taskLabel(project, move.task), move)
    case 'TakeAsIs': return [Markdown.make(`Take ${taskLabel(project, move.task)} as is: ${move.why}`)]
    case 'TryAgain': return [Markdown.make(`Try ${taskLabel(project, move.task)} again.`)]
    case 'Drop': return dropEffectLines(taskLabel(project, move.task), move)
    case 'Accept': return acceptEffectLines(project, move)
    case 'Settings': return [
      Markdown.make('Change the project settings'),
      Markdown.make(`Retry limit · ${move.retryLimit}`),
      Markdown.make(`Host wait · ${move.hostWait} minutes`),
      Markdown.make(`Why: ${move.why}`),
    ]
    case 'AddBudget': return [
      Markdown.make(`Add budget to ${taskLabel(project, move.task)}`),
      Markdown.make(`Budget · ${actBudgetWords(move.value)}`),
    ]
    case 'Remove': return [Markdown.make(`Remove the proposal ${move.proposal}: ${move.why}`)]
    case 'Start': return [Markdown.make('Accept and activate the onboarding drafts.')]
    case 'Split':
      return splitEffectLines(move.partition, (key: Of<typeof TaskKey>) => taskLabel(project, key))
    case 'Usage': return [Markdown.make(`Record ${move.tokens} tokens for session ${move.session}.`)]
    case 'Activation': return [Markdown.make(`${move.step} project activation.`)]
  }
}

// The exact encoded value behind an accept, for the value kinds the card cannot spell out.
export const actEffectValue = (project: Project, move: Of<typeof ActMove>): string | undefined => {
  if (move._tag !== 'Accept') return undefined
  const proposal = project.proposals.get(move.proposal)
  return proposal ? proposalText(proposal.subject.value) : undefined
}

// The card's shared lines are the words renderer's own lines, so the CLI and the page cannot
// disagree about the relayer or the move. The effect lines are the card's own.
export const actCardWords = (project: Project, act: RelayedAct): readonly Of<typeof Markdown>[] => [
  ...relayedActWords(project, act).split('\n').map((line) => Markdown.make(line)),
  ...actEffectLines(project, act.move),
]
