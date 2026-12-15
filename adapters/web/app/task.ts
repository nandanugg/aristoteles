import { useEffect, useState } from 'preact/hooks'
import { html } from 'htm/preact'
import { DateTime, Result } from 'effect'
import type { History } from '../../../core/state/history.ts'
import { collectedReview, currentCollectedFiles, type CollectedReview, type CurrentCollection, type CurrentFile } from '../../../core/state/parent-review.ts'
import { taskChildren, taskCarriedResults } from '../../../core/derived/project/task-tree.ts'
import { availableSteps, type AvailableStep } from '../../../core/derived/project/next-step.ts'
import { taskDuty } from '../../../core/derived/project/waits.ts'
import { reviewEvidence } from './project-evidence.ts'
import { waitReasonChip } from './project-reasons.ts'
import { runBudgetStatus } from '../../../core/derived/project/usage.ts'
import { recheckUnaffected } from '../../../core/derived/project/guidance-changes.ts'
import { contractBasisWords, criterionWords, relayedActWords, taskCriterionWords } from '../../words/project.ts'
import { summaryView } from './summary.ts'
import { LineNumber, ItemState, Rationale, raisedReason, proposalText, applicableContract, attemptToDrop, attemptToObserve, inheritedAttempt, observationWaits, parentOf, pendingFix, pinnedContracts, roleOf, runBudget, runRoot, senderOf, staffByKey, takeAsIsEligibility, taskAdmission, taskDropDisposition, taskDropRequest, taskMembership, taskReviewCriteria, taskRole, taskReviewer, unsettledAttempt, moveTask, type AttemptNumber, type ContractText, type Evidence, type Party, type Project, type ReviewCriterion, type StoredEvent, type Task, type TaskKey, type Timestamp, type Of, type PreviousResult, type WholeFile } from '../../../core/schema/project.ts'
import { operationFailures, taskOperations } from '../../../core/derived/project/operations.ts'

// The next move of a task, from the engine's own step for the owner and, when no owner step is
// due, from the task line's owed party. The card never picks a move the line table does not owe.
const NEXT_WORDS: Readonly<Record<AvailableStep['for'], string>> = {
  Report: 'report the result',
  Answer: 'answer the question',
  Choose: 'choose the fix',
  Assign: 'assign the review',
  Split: 'split it into parts',
  Assess: 'assess the fix',
  TryAgain: 'try it again once',
  DraftFix: 'draft the fix',
  Contract: 'write the contract',
  Stop: 'confirm the stop',
  Interference: 'handle the interference',
}
// A criterion's owner-facing view: a standard shows its summary; a rule or direction
// criterion its brief; a contract promise its text.
const criterionOwner = (criterion: ReviewCriterion): ReturnType<typeof html> | string =>
  criterion._tag === 'Standard' ? summaryView({ summary: criterion.summary })
    : criterion._tag === 'Contract' ? String(criterion.text)
      : String(criterion.brief)

// An item records how its Done result was observed: a fixed ref or a moving snapshot.
const itemStateWords = (state: Of<typeof ItemState>): string =>
  state._tag === 'Revision' ? `Revision ${state.ref}` : state._tag
const OWES_WORDS: Readonly<Record<Party, string>> = {
  Assignee: 'the assignee reports',
  Reviewer: 'the reviewer checks it',
  Sender: 'the sender moves next',
  Staff: 'the staff moves next',
  Engine: 'the engine moves it on',
  Host: 'the host relays',
  Pipeline: 'the pipeline decides',
  Owner: 'you move next',
  Recipient: 'the recipient answers',
  Proposer: 'the proposer moves next',
  Anyone: 'anyone may move',
  None: 'no move owed',
}

export const taskNextWords = (
  project: Project, task: Task, events: readonly StoredEvent[] = [], now?: Of<typeof Timestamp>,
  history?: History,
): string => {
  const step = availableSteps(project, project.owner, events, now, history).find((candidate) =>
    candidate.subject._tag === 'Task' && candidate.subject.task.key === task.key)
  // A dropped task's Stop step is the sender's settle, not a live stop to confirm.
  if (step) return task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined
    ? 'you report what was found'
    : 'you ' + NEXT_WORDS[step.for]
  // A requested stop names the work it stops; a dropped task owes nobody once settled.
  if (task.phase._tag === 'Requested') return task.phase.work._tag === 'Review'
    ? 'the reviewer confirms the stop' : 'the assignee confirms the stop'
  if (task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined)
    return 'the sender reports the finding'
  return OWES_WORDS[taskDuty(task)]
}

function FileResult({ file }: {
  readonly file: WholeFile
}) {
  const { image } = file
  const contents = image._tag === 'Present' ? image.contents : image.previousContents
  const lines = contents.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return html`<details>
    <summary>${file.path}${image._tag === 'Deleted' ? ' · Deleted' : ''}</summary>
    <pre><code>${lines.map((line, index) => {
      const number = index + 1
      return file.changed.some(({ first, last }) => number >= first && number <= last)
        ? html`<mark>${line}${'\n'}</mark>` : line + '\n'
    })}</code></pre>
  </details>`
}
export const fileResult = (props: Parameters<typeof FileResult>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${FileResult} ...${props} key=${key} />`

// A returned task shows the result the return cites, so a replacement staff reads
// the prior work from the brief instead of the old writer’s session.
function PreviousResultView({ previous }: {
  readonly previous: Of<typeof PreviousResult>
}) {
  if (previous._tag !== 'Present') return null
  return html`<section aria-label="Previous result">
    <h4>Previous result</h4>
    <p>${previous.result.answer}</p>
    ${previous.result.files.map((file) => fileResult({ file }, file.path))}
  </section>`
}
export const previousResult = (props: Parameters<typeof PreviousResultView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${PreviousResultView} ...${props} key=${key} />`

// Every broken promise of a return is shown with its own evidence, not only the first.
function BrokenPromisesView({ promises, current }: {
  readonly promises: readonly { readonly text: Of<typeof ContractText>; readonly evidence: Of<typeof Evidence> }[]
  readonly current: (evidence: Of<typeof Evidence>) => CurrentFile | undefined
}) {
  return html`<section aria-label="Review feedback">
    <h4>Broken promises</h4>
    ${promises.map((promise, index) => html`<div key=${index}>
      <p>${promise.text}</p>${reviewEvidence({ evidence: promise.evidence, current: current(promise.evidence) })}
    </div>`)}
  </section>`
}
export const brokenPromises = (props: Parameters<typeof BrokenPromisesView>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${BrokenPromisesView} ...${props} key=${key} />`

// A destination drop of a started attempt needs its finding; a stop request does not.
// A replaced task is off the line, so neither its phase nor its raw record asks a finding.
export const dropRequiresFinding = (project: Project, task: Task): boolean =>
  taskMembership(project, task) !== 'Current' ? false
    : task.phase._tag === 'Dropped'
      ? unsettledAttempt(task) !== undefined
      : taskDropDisposition(project, task) === 'Immediate' && attemptToDrop(project, task) !== undefined

const evidenceCurrent = (current: CurrentCollection | undefined, evidence: Of<typeof Evidence>) =>
  current && evidence.observed._tag === 'Quote' ? current.get(evidence.observed.file) : undefined

function CollectedInputs({ inputs, current }: {
  readonly inputs: readonly CollectedReview[]
  readonly current: CurrentCollection | undefined
}) {
  return html`<ol aria-label="Collected results">${inputs.map(({ reference, completion, inputs: nested }) => html`
    <li key=${reference.doneIn}>
      <details>
        <summary>${reference.task} · reported at ${completion.result.reportedIn} · Done at ${reference.doneIn}</summary>
        ${completion.result._tag === 'Attempt' && completion.result.state._tag !== 'None'
          ? html`<p>Item state · ${itemStateWords(completion.result.state)}</p>` : null}
        ${completion.result._tag === 'Attempt'
          ? completion.result.files.map((file) => fileResult({ file }, file.path)) : null}
        ${completion.outcomes.map((outcome, index) => html`<div key=${index}>
          <p>${criterionWords(outcome.criterion)} · ${outcome._tag}</p>${reviewEvidence({ evidence: outcome.evidence,
            current: evidenceCurrent(current, outcome.evidence) })}
        </div>`)}
        ${nested.length ? collectedInputs({ inputs: nested, current }) : null}
      </details>
    </li>`)}
  </ol>`
}
export const collectedInputs = (props: Parameters<typeof CollectedInputs>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${CollectedInputs} ...${props} key=${key} />`

function CurrentImages({ files }: {
  readonly files: CurrentCollection
}) {
  return html`<section aria-label="Current composed results">
    <h4>Current serial whole</h4>
    ${[...files.values()].map((file) => {
      const contents = file.file.image._tag === 'Present' ? file.file.image.contents : file.file.image.previousContents
      const text = contents.split(/\r?\n/u)
      if (text.at(-1) === '') text.pop()
      return html`<details key=${file.path}>
        <summary>${file.path}</summary>
        <pre><code>${text.map((line, index) => {
          const owners = file.owners.get(LineNumber.make(index + 1)) ?? []
          return owners.length ? html`<mark title=${owners.map(({ task, doneIn }) => `${task} at ${doneIn}`).join(', ')}>${line}${'\n'}</mark>` : line + '\n'
        })}</code></pre>
      </details>`
    })}
  </section>`
}
export const currentImages = (props: Parameters<typeof CurrentImages>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${CurrentImages} ...${props} key=${key} />`

// The one word for a task's phase on every page surface: the line state, with the one
// two-word state spelled out. The board row and the task card cannot drift apart.
export const taskStateWords = (phase: Task['phase']): string =>
  phase._tag === 'ReadyToReview' ? 'Ready to review' : phase._tag

// The page's observation duty is the one M1 derivation, not the raw lastAttempt: a
// settled Sent attempt is not announced again. The inherited notice names the nearest
// started ancestor; the wait notices name the predecessor's unsettled attempt.
export type TaskObservation = Readonly<{
  readonly ownNotice: Of<typeof AttemptNumber> | undefined
  readonly inherited: { readonly task: Task; readonly attempt: Of<typeof AttemptNumber> } | undefined
  readonly waits: readonly Of<typeof TaskKey>[]
}>
export const taskObservation = (project: Project, task: Task): TaskObservation => {
  const { phase } = task
  const duty = attemptToObserve(project, task)
  const from = inheritedAttempt(project, task)
  const inherited = (phase._tag === 'Sent' || phase._tag === 'Split' || phase._tag === 'Working') &&
    from !== undefined && Number(from.attempt) === Number(duty) ? from : undefined
  const ownNotice = (phase._tag === 'Working' || phase._tag === 'Sent' || phase._tag === 'Split') &&
    duty !== undefined && inherited === undefined ? duty : undefined
  return { ownNotice, inherited, waits: observationWaits(project, task) }
}

// The owner's decisions on a task are read-only on the page: the owner tells the host, and
// the host relays the checked act. The choices follow the same eligibility rules the task line
// and the board's owner list use, never invented by the card.
export const ownerCoordinates = (project: Project, task: Task): boolean =>
  taskMembership(project, task) === 'Current' && senderOf(project, task)?._tag === 'Human'

export const ownerDecisionWords = (
  project: Project, task: Task, history: History, events: readonly StoredEvent[],
  now: Of<typeof Timestamp>,
): readonly Of<typeof Rationale>[] => {
  if (taskMembership(project, task) !== 'Current') return []
  const phase = task.phase
  const raised = phase._tag === 'Raised' ? phase : undefined
  const budgetRoot = runRoot(project, task)
  const rootBudget = budgetRoot === task && (phase._tag === 'Sent' || phase._tag === 'Working' || phase._tag === 'Split') &&
    runBudget(task) !== undefined
    ? runBudgetStatus(project, task, events, now, history) : undefined
  const spentUnraised = rootBudget?.spent._tag === 'Used'
  const budgetLimit = raised && raisedReason(raised) === 'Budget'
    ? runBudgetStatus(project, task, events, now, history).limit
    : spentUnraised ? rootBudget.limit : undefined
  const drop = phase._tag === 'Dropped'
    ? unsettledAttempt(task) === undefined ? 'Unavailable' : 'Immediate'
    : taskDropDisposition(project, task)
  const ownerMayAct = ownerCoordinates(project, task)
  const mayTakeAsIs = raised !== undefined && takeAsIsEligibility(raised) === 'Allowed'
  const mayAddBudget = budgetLimit !== undefined &&
    ((raised !== undefined && raisedReason(raised) === 'Budget') || spentUnraised)
  const mayDrop = drop !== 'Unavailable' && ownerMayAct
  return [
    ...(mayAddBudget ? [Rationale.make('add budget')] : []),
    ...(mayTakeAsIs ? [Rationale.make('take the result as is')] : []),
    ...(mayDrop ? [Rationale.make(phase._tag === 'Dropped' ? 'report the finding'
      : drop === 'Request' ? 'request a drop' : 'drop the task')] : []),
  ]
}

function TaskPanelBody({ task, project, history, events, embedded, now }: {
  readonly task: Task
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly embedded: boolean
  readonly now: Of<typeof Timestamp>
}) {
  const { phase } = task
  const admission = phase._tag === 'Sent' ? taskAdmission(project, task) : undefined
  const parent = parentOf(project, task.key)
  const contract = parent ? applicableContract(project, parent, project.read) : undefined
  const pending = taskDropRequest(task)
  const raised = phase._tag === 'Raised' ? phase : undefined
  const failures = raised ? operationFailures(events) : []
  const retained = raised?.retained._tag === 'Retained' ? raised.retained : undefined
  const proposal = raised ? pendingFix(project, task.key) : undefined
  const result = phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing' || phase._tag === 'Done' ? phase.result
    : phase._tag === 'Split' && phase.feedback._tag === 'Review' ? phase.feedback.result : retained?.result
  const collected = result?._tag === 'CollectedResults' ? collectedReview(project, history, result) : undefined
  const currentView = result?._tag === 'CollectedResults' ? currentCollectedFiles(project, history, result) : undefined
  const currentFiles = currentView && Result.isSuccess(currentView) ? currentView.success : undefined
  const currentFor = (evidence: Of<typeof Evidence>): CurrentFile | undefined =>
    evidenceCurrent(currentFiles, evidence)
  const feedback = phase._tag === 'Working' ? phase.attempt.feedback : phase._tag === 'Sent' ? phase.feedback : null
  const previous = phase._tag === 'Working' || phase._tag === 'Sent' ? phase.previous : null
  const outcomes = phase._tag === 'Reviewing' || phase._tag === 'Done' ? phase.outcomes : retained?.outcomes
  const recheck = (phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing') && phase.basis._tag === 'Recheck'
    ? phase.basis : null
  // The current accepted contract is what this review checks. A part's earlier execution
  // pin is history; it must never read as a current requirement.
  const contracts = taskReviewCriteria(project, task).filter((criterion) => criterion._tag === 'Contract')
  const earlierContracts = pinnedContracts(project, task)
  const unsettled = unsettledAttempt(task)
  const { ownNotice, inherited, waits } = taskObservation(project, task)
  const carried = taskCarriedResults(project, task)
  // A relayed act that decided this task is part of its history, not a board column; every
  // relayed act applies at once, so each reads here with its real effect.
  const acts = [...project.acts.values()].filter((act) => moveTask(act.move) === task.key)
  const ownerStep = availableSteps(project, project.owner, events, now, history)
    .some((candidate) => candidate.subject._tag === 'Task' && candidate.subject.task.key === task.key)
  const budgetRoot = runRoot(project, task)
  const budgetMeter = runBudgetStatus(project, task, events, now, history)
  const spentUnraised = budgetRoot === task &&
    (phase._tag === 'Sent' || phase._tag === 'Working' || phase._tag === 'Split') &&
    runBudget(task) !== undefined && budgetMeter.spent._tag === 'Used'
  const budgetChoice = ownerStep && (spentUnraised || (raised !== undefined && raisedReason(raised) === 'Budget'))
  const decisions = ownerDecisionWords(project, task, history, events, now)
  const drop = phase._tag === 'Dropped'
    ? unsettledAttempt(task) === undefined ? 'Unavailable' : 'Immediate'
    : taskDropDisposition(project, task)
  const ownerMayAct = ownerCoordinates(project, task)
  const sender = senderOf(project, task)
  const senderStaff = sender?._tag === 'Staff' ? staffByKey(project, sender.key) : undefined
  const senderAction = phase._tag === 'Dropped' ? 'report the finding'
    : drop === 'Request' ? 'request the drop' : 'drop this task'
  const priorCompletions = [...history.completed.entries()]
    .filter(([, completion]) => completion.task === task.key)
    .map(([doneIn, completion]) => ({ ...completion.result, doneIn }))
    .sort((left, right) => left.doneIn - right.doneIn)
  const body = html`<div class="card-body">
    ${ownNotice === undefined ? null : html`<section aria-label="Observation due">
      <p>Observe what attempt ${ownNotice} left and report it.</p>
      <p>Already done: that is the result; do not redo it. Not done: do it. Partly done: report what stands first, then finish it.</p>
      ${unsettled === undefined ? null : html`<p>Attempt ${unsettled} has no reported result; it stays unsettled.</p>`}
    </section>`}
    ${inherited === undefined ? null : html`<section aria-label="Inherited attempt">
      <p>Observe what attempt ${inherited.attempt} of ${inherited.task.key} left and report it.</p>
      <p>Already done: that is the result; do not redo it. Not done: do it. Partly done: report what stands first, then finish it.</p>
    </section>`}
    ${waits.flatMap((key) => {
      const prior = project.tasks.get(key)
      const attempt = prior && unsettledAttempt(prior)
      return attempt === undefined ? [] : [html`<section key=${key} aria-label="Unsettled predecessor">
        <p>Observe what attempt ${attempt} of ${key} left and report it.</p>
        <p>This part waits until ${key} attempt ${attempt} is observed and reported.</p>
      </section>`]
    })}
    <p class="desc">${summaryView({ summary: task.summary })}</p>
    ${task.labels.length ? html`<p class="labels">Labels · ${task.labels.map(({ name, value }) => `${name}=${value}`).join(' · ')}</p>` : null}
    ${task.artifact._tag === 'Named' ? html`<p class="artifact">Artifact · ${task.artifact.name} · ${task.artifact.instance}</p>` : null}
    <p class="for">stage ${task.stage} · for ${roleOf(project.roles, taskRole(task))?.name ?? taskRole(task)}
      · reviewer ${roleOf(project.roles, taskReviewer(task))?.name ?? taskReviewer(task)}
      · next: ${taskNextWords(project, task, events ?? [], now, history)}
      ${waitReasonChip({ project, task, events })}</p>
    ${(() => {
      const run = budgetRoot.run
      if (run._tag !== 'Run') return null
      const meter = budgetMeter
      const limitWords = [
        meter.limit.tokens._tag === 'Limited' ? `${meter.limit.tokens.max} tokens` : 'unlimited tokens',
        meter.limit.minutes._tag === 'Limited' ? `${meter.limit.minutes.max}m` : 'unlimited minutes',
      ].join(' · ')
      const budgetWords = [
        run.budget.tokens._tag === 'Limited' ? `${run.budget.tokens.max} tokens` : 'unlimited tokens',
        run.budget.minutes._tag === 'Limited' ? `${run.budget.minutes.max}m` : 'unlimited minutes',
      ].join(' · ')
      return html`<p class="run-facts">
        Run basis: ${run.basis._tag === 'Previous' ? run.basis.task : 'None'}
        · Run budget: ${budgetWords} · Run concurrency: ${run.concurrency}
        · budget ${meter.used.tokens} tokens, ${meter.used.minutes}m used · limit ${limitWords}${meter.spent._tag === 'Used' ? ' spent' : ''}
      </p>`
    })()}
    ${budgetChoice ? html`<section aria-label="Budget spent">
      <h4>Budget spent</h4>
      <p>The run spent its budget. Tell the host what you decide${decisions.length ? ': ' + decisions.join(', ') : ''}.</p>
    </section>` : null}
    <details>
      <summary>Task brief</summary>
      <p>${task.direction.value.name} · version ${task.direction.number}</p>
      <p>Responsibility version ${task.responsibility.number}</p>
      <ol aria-label="Direction stages">${task.direction.value.stages.map((stage, index) => html`<li key=${index}>
        ${stage.name} · ${roleOf(project.roles, stage.role)?.name ?? stage.role} · ${stage.brief}
      </li>`)}</ol>
      ${taskReviewCriteria(project, task).map((rule, index) => html`<p key=${index}>${taskCriterionWords(project, task, rule)} · ${criterionOwner(rule)}</p>`)}
    </details>
    ${admission === 'Predecessor' ? html`<p>Waiting for the preceding part.</p>` : null}
    ${admission === 'Contract' ? html`<p>Waiting for the parent’s accepted contract.</p>` : null}
    ${recheck ? html`<section aria-label="To check">
      <h4>Recheck · direction version ${recheck.direction.number}</h4>
      <ul aria-label="Criteria to check">${recheck.changed.map((criterion, index) =>
        html`<li key=${'check-' + index}>To check · ${taskCriterionWords(project, task, criterion)} · ${criterionOwner(criterion)}</li>`)}</ul>
      ${recheck.removed.length ? html`<ul aria-label="Removed criteria">${recheck.removed.map((criterion, index) =>
        html`<li key=${'removed-' + index}>Removed · ${taskCriterionWords(project, task, criterion)} · ${criterionOwner(criterion)}</li>`)}</ul>` : null}
      <p>${recheckUnaffected(project, task, recheck).length} unaffected outcome${recheckUnaffected(project, task, recheck).length === 1 ? '' : 's'} kept.</p>
    </section>` : null}
    ${contract ? html`<section aria-label="Parent contract">
      <h4>Contract · version ${contract.number} · accepted in event ${contract.acceptedIn}</h4>
      <ul>${contract.value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
      <p class="muted">Basis · ${contractBasisWords(project, contract.value.basis)}</p>
    </section>` : null}
    ${task.work._tag === 'Parent' && contracts.length ? html`<section aria-label="Contracts this review checks">
      <h4>Contracts this review checks</h4>
      <ul>${contracts.map((criterion, index) => html`<li key=${'contract-' + index}>${taskCriterionWords(project, task, criterion)} · ${criterionOwner(criterion)}</li>`)}</ul>
    </section>` : null}
    ${task.work._tag === 'Parent' && earlierContracts.length ? html`<section aria-label="Earlier execution contracts">
      <h4>Earlier execution contracts · history</h4>
      ${earlierContracts.map(({ contract }) => html`<div key=${contract.number}>
        <p>History · contract ${contract.number} · ${contractBasisWords(project, contract.value.basis)}</p>
        <ul>${contract.value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
      </div>`)}
    </section>` : null}
    ${task.work._tag === 'Parent' ? html`<section aria-label="Current partition">
      <p>${task.work.partition.why}</p><p>${task.work.partition.reviewFit}</p>
      <ol>${task.work.partition.parts.map((part) => {
        const child = project.tasks.get(part.task)
        const role = child ? taskRole(child) : undefined
        return html`<li key=${part.task}>
        <strong>${child?.name ?? part.task}</strong>${child ? html` · ${child.stage}` : null} · ${role ? roleOf(project.roles, role)?.name ?? role : part.task} · ${part.order._tag}
        ${part.order._tag === 'Serial' ? html`<span> · after ${part.order.after.map((key) => project.tasks.get(key)?.name ?? key).join(', ')} (${part.order.needs})</span>` : null}
        <span> · ${part.why}</span>
        ${child?.labels.length ? html`<span> · ${child.labels.map(({ name, value }) => name + '=' + value).join(', ')}</span>` : null}
        ${child?.artifact._tag === 'Named' ? html`<span> · artifact ${child.artifact.name}=${child.artifact.instance}</span>` : null}
      </li>`
      })}</ol>
    </section>` : null}
    ${carried.length ? html`<section aria-label="Carried results">
      <h4>Carried from the basis run</h4>
      <ol>${carried.map((part) => html`<li key=${part.key}>
        <strong>${part.name}</strong> · ${part.key} · Done at ${part.changedIn}
        ${part.phase._tag === 'Done' && part.phase.result._tag === 'Attempt'
          ? html`<p>${part.phase.result.answer}</p>
            ${part.phase.result.state._tag === 'None' ? null : html`<p>Item state · ${itemStateWords(part.phase.result.state)}</p>`}` : null}
      </li>`)}</ol>
    </section>` : null}
    ${phase._tag === 'Working' ? html`<p>Attempt ${phase.attempt.number}</p>` : null}
    ${taskOperations(task).length ? html`<section aria-label="Operations">
      <h4>Operations</h4>
      <ul aria-label="Operations">${taskOperations(task).map(({ kind, handle, status, previous: prior }) =>
        html`<li key=${handle}><strong>${kind}</strong> · ${handle} · ${status._tag}${prior._tag === 'Present' ? html` · retries ${prior.handle}` : null}
          ${status._tag === 'Failed' ? status.evidence.map((evidence, index) => reviewEvidence({ evidence }, index)) : null}</li>`)}</ul>
    </section>` : null}
    ${previous ? previousResult({ previous }) : null}
    ${acts.length ? html`<details aria-label="Relayed acts on this task">
      <summary>Relayed acts · ${acts.length}</summary>
      ${acts.map((act) => html`<section key=${act.key} id=${act.key}>
        ${relayedActWords(project, act).split('\n').map((words, at) => html`<p key=${at}>${words}</p>`)}
      </section>`)}
    </details>` : null}
    ${priorCompletions.length ? html`<details class="task-history">
      <summary>Earlier results from the journal · ${priorCompletions.length}</summary>
      ${priorCompletions.map((completion) => html`<section key=${completion.doneIn} aria-label=${`Result completed at ${completion.doneIn}`}>
        <h4>Done at ${completion.doneIn} · reported at ${completion.result.reportedIn}</h4>
        ${completion.result._tag === 'Attempt' ? html`<p>${completion.result.answer}</p>
          ${completion.result.files.map((file) => fileResult({ file }, file.path))}` : null}
        ${completion.outcomes.map((outcome, index) => html`<details key=${index}>
          <summary>${taskCriterionWords(project, task, outcome.criterion)} · ${outcome._tag}</summary>
          ${reviewEvidence({ evidence: outcome.evidence })}
        </details>`)}
        <p class="muted">Accepted · ${completion.accepted._tag}${completion.accepted._tag === 'Owner' ? ` · ${completion.accepted.why}` : ''}</p>
      </section>`)}
    </details>` : null}
    ${collected && (Result.isSuccess(collected) ? html`<section aria-label="Collected results">
        <h4>${raised ? 'Retained result' : 'Collected results'}</h4>
        ${collectedInputs({ inputs: collected.success, current: currentFiles })}
      </section>`
      : html`<p role="status">${collected.failure.why}</p>`)}
    ${currentFiles ? currentImages({ files: currentFiles }) : null}
    ${result?._tag === 'Attempt' ? html`<section aria-label=${raised ? 'Retained result' : 'Result'}>
      <h4>${raised ? 'Retained result' : 'Result'}</h4>
      <p>${result.answer}</p>
      ${result.found._tag === 'None' ? null : html`<p>Found: ${result.found._tag}</p>
        ${result.found.evidence.map((evidence, index) => reviewEvidence({ evidence }, index))}`}
      ${result.state._tag === 'None' ? null : html`<p>Item state · ${itemStateWords(result.state)}</p>`}
      ${result.files.map((file) => fileResult({ file }, file.path))}
    </section>` : null}
    ${phase._tag === 'ReadyToReview' ? html`<p role="status">Waiting for committed command outcomes.</p>` : null}
    ${outcomes?.map((outcome, index) => html`<details key=${index}>
      <summary>${taskCriterionWords(project, task, outcome.criterion)} · ${outcome._tag}${outcome.evidence.observed._tag === 'CommandOutput' ? ' · exit ' + outcome.evidence.observed.exit : ''}</summary>
      ${reviewEvidence({ evidence: outcome.evidence, current: currentFor(outcome.evidence) })}
    </details>`)}
    ${feedback?._tag === 'Review' ? html`<section aria-label="Review feedback">
      <h4>Review feedback</h4>
      ${feedback.breaks.map((outcome, index) => html`<div key=${index}><p>${taskCriterionWords(project, task, outcome.criterion)}</p>${reviewEvidence({ evidence: outcome.evidence, current: currentFor(outcome.evidence) })}</div>`)}
    </section>` : feedback?._tag === 'BrokenPromise'
      ? brokenPromises({ promises: feedback.promises, current: currentFor }) : null}
    ${phase._tag === 'Split' && phase.feedback._tag === 'Review' ? html`<section aria-label="Review feedback">
      <h4>Review feedback</h4>
      ${phase.feedback.breaks.map((outcome, index) =>
        html`<div key=${index}><p>${taskCriterionWords(project, task, outcome.criterion)}</p>${reviewEvidence({ evidence: outcome.evidence, current: currentFor(outcome.evidence) })}</div>`)}
    </section>` : null}
    ${phase._tag === 'Split' && phase.feedback._tag === 'BrokenPromise'
      ? brokenPromises({ promises: phase.feedback.promises, current: currentFor }) : null}
    ${raised ? html`<section aria-label="Raised task">
      <h4>Raised · ${raisedReason(raised)}</h4>
      <p>${raised.cause._tag === 'Brief'
        ? 'The brief is too big: ' + raised.cause.why
        : raised.cause._tag === 'Budget' ? 'Run budget spent: ' + raised.cause.why
        : 'Reported by the work with its evidence.'}</p>
      ${raised.found._tag === 'None' ? null : html`<p>Found: ${raised.found._tag}</p>
        ${raised.found.evidence.map((evidence, index) => reviewEvidence({ evidence }, index))}`}
      ${raised.cause._tag === 'Work'
        ? raised.cause.evidence.map((evidence) => reviewEvidence({ evidence })) : null}
      ${failures.length ? html`<p>Operation failures by kind: ${failures
        .map(({ kind, failures: count }) => `${kind} ×${count}`).join(', ')}</p>` : null}
      ${raised.fix._tag === 'Unassessed'
        ? html`<p class="muted">The fix is not assessed yet.</p>`
        : html`<p><strong>Missed</strong> · ${raised.fix.assessment.missed} · ${raised.fix.assessment.why}</p>
          ${raised.fix.assessment.missed === 'MovingArtifact' ? html`<p>Work from the artifact’s current state.</p>` : null}`}
      ${retained
        ? html`<p><strong>Retained result</strong> · ${retained.result._tag === 'Attempt'
          ? `attempt ${retained.result.attempt.number}`
          : 'collected part results'}${retained.outcomes.length
          ? ` · ${retained.outcomes.length} outcome${retained.outcomes.length === 1 ? '' : 's'}` : ''}${retained.feedback._tag === 'None'
          ? '' : ` · feedback ${retained.feedback._tag}`}</p>`
        : html`<p class="muted">No result was retained.</p>`}
      ${proposal
        ? html`<p><strong>Fix proposal</strong> · ${proposal.key} · ${proposal.phase._tag}${proposal.phase._tag === 'WaitingForOwner' ? ' · waits for you' : ''}</p>`
        : html`<p class="muted">No fix proposal yet.</p>`}
      ${proposal?.phase._tag === 'WaitingForOwner'
        ? html`<details class="raised-fix"><summary>Fix value · ${proposal.subject.value._tag}</summary>
            <pre>${proposalText(proposal.subject.value)}</pre>
          </details>`
        : proposal?.phase._tag === 'Drafting' && proposal.phase.feedback._tag === 'Owner'
          ? html`<p class="muted">The owner returned this fix: ${proposal.phase.feedback.why}</p>` : null}
      <p class="muted">Tell the host what you decide about this raise${decisions.length ? ': ' + decisions.join(', ') : ''}.</p>
    </section>` : null}
    ${pending ? html`<p role="status">${pending.reason._tag === 'Budget'
      ? `Stop requested · run budget spent · ${pending.why}`
      : `Stop requested · dropped by sender · ${pending.why}`}</p>` : null}
    ${phase._tag === 'Done' && phase.accepted._tag === 'Owner' ? html`<p>Taken as is · ${phase.accepted.why}</p>` : null}
    ${phase._tag === 'Dropped' ? html`<section aria-label="Dropped task"><h4>Dropped</h4>
      <p>${phase.why}</p>
      ${phase.found._tag === 'None' ? null : html`<p>Found: ${phase.found._tag}</p>
        ${phase.found.evidence.map((evidence, index) => reviewEvidence({ evidence }, index))}`}
      ${unsettled !== undefined ? html`<p class="muted">Tell the host what you found to settle the drop.</p>` : null}
    </section>` : null}
    ${decisions.length && !budgetChoice && !raised && !(phase._tag === 'Dropped' && unsettled !== undefined)
      ? html`<p class="muted tell-host">Tell the host what you decide: ${decisions.join(', ')}.</p>` : null}
    ${drop !== 'Unavailable' && !ownerMayAct && senderStaff
      ? html`<p class="muted" role="status">Only the sender, ${senderStaff.name}, can ${senderAction}.</p>` : null}
    </div>`
  // A board row draws its own head and opens the body under it; the standalone card keeps both.
  return embedded ? html`<div class="task-detail">${body}</div>` : html`<article class=${parentOf(project, task.key) ? 'card task inside' : 'card task'} aria-label=${task.name} id=${task.key}>
    <div class="card-head"><strong class="task-title">${task.name}</strong>
      <span class=${`state ${phase._tag.toLowerCase()}`}>${taskStateWords(phase)}</span>
    </div>
    ${body}
  </article>`
}

// A quiet run with a minute budget ticks against the current clock, not only the last
// journal event, so a spent run surfaces its due step without waiting for a write. Only
// the ticking body holds the clock hook; a task with no minute budget renders directly.
function LiveTaskPanel({ task, project, history, events, embedded }: {
  readonly task: Task
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly embedded: boolean
}): ReturnType<typeof html> {
  const [now, setNow] = useState<Of<typeof Timestamp>>(() => DateTime.makeUnsafe(Date.now()))
  useEffect(() => {
    setNow(DateTime.makeUnsafe(Date.now()))
    const timer = setInterval(() => setNow(DateTime.makeUnsafe(Date.now())), 5_000)
    return () => clearInterval(timer)
  }, [])
  return TaskPanelBody({ task, project, history, events, embedded, now })
}

function TaskPanel({ task, project, history, events, embedded }: {
  readonly task: Task
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly embedded: boolean
}): ReturnType<typeof html> {
  const hasMinuteBudget = runBudget(runRoot(project, task))?.minutes._tag === 'Limited'
  if (!hasMinuteBudget) return TaskPanelBody({ task, project, history, events, embedded, now: DateTime.makeUnsafe(Date.now()) })
  return liveTaskPanel({ task, project, history, events, embedded })
}
export const liveTaskPanel = (props: Parameters<typeof LiveTaskPanel>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${LiveTaskPanel} ...${props} key=${key} />`

function TaskTree(props: Parameters<typeof TaskPanel>[0]): ReturnType<typeof html> {
  const children = taskChildren(props.project, props.task)
  return html`<section class="task-tree">
    ${taskPanel(props)}
    ${children.length > 0 ? html`<ol aria-label="Current task parts">${children.map((task) =>
      html`<li key=${task.key}>${taskTree({ ...props, task })}</li>`)} </ol>` : null}
  </section>`
}
export const taskPanel = (props: Parameters<typeof TaskPanel>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TaskPanel} ...${props} key=${key} />`
export const taskTree = (props: Parameters<typeof TaskTree>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${TaskTree} ...${props} key=${key} />`
