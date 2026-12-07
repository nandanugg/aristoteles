import { useEffect, useState } from 'preact/hooks'
import { html } from 'htm/preact'
import { DateTime, Result, Schema } from 'effect'
import { reviewInput } from './review-input.ts'
import type { ProposalReply } from './project-api.ts'
import type { History } from '../../../core/state/history.ts'
import { collectedReview, currentCollectedFiles, type CollectedReview, type CurrentCollection, type CurrentFile } from '../../../core/state/parent-review.ts'
import { taskChildren, taskCarriedResults } from '../../../core/derived/project/task-tree.ts'
import { availableSteps, type AvailableStep } from '../../../core/derived/project/next-step.ts'
import { taskDuty } from '../../../core/derived/project/waits.ts'
import { reviewEvidence } from './project-evidence.ts'
import { waitReasonChip } from './project-reasons.ts'
import { runBudgetStatus } from '../../../core/derived/project/usage.ts'
import { contractBasisWords, criterionWords, taskCriterionWords } from '../../words/project.ts'
import { Rationale, LineNumber, Found, ItemState, refuse, raisedReason, proposalText, applicableContract, attemptToDrop, attemptToObserve, inheritedAttempt, observationWaits, parentOf, pendingFix, pinnedContracts, senderOf, staffByKey, takeAsIsEligibility, roleOf, runBudgetFact, runRoot, taskAdmission, taskDropDisposition, taskDropRequest, taskMembership, taskPromptCriteria, taskReviewCriteria, TaskReviewFacts, taskRole, unsettledAttempt, addBudgetInput, factValueWords, BudgetMinutes, TokenCount, type AttemptNumber, type ContractText, type Evidence, type Party, type Project, type Refusal, type StoredEvent, type Submission, type Task, type TaskKey, type Timestamp, type Of, type PreviousResult, type WholeFile } from '../../../core/schema/project.ts'
import { operationFailures, taskOperations } from '../../../core/derived/project/operations.ts'

// The next move of a task, from the engine's own step for the owner and, when no owner step is
// due, from the task line's owed party. The card never picks a move the line table does not owe.
const NEXT_WORDS: Readonly<Record<AvailableStep['for'], string>> = {
  Report: 'report the result',
  Answer: 'answer the question',
  Choose: 'choose the fix',
  Review: 'review the stage',
  Assign: 'assign the review',
  Split: 'split it into parts',
  Assess: 'assess the fix',
  TryAgain: 'try it again once',
  DraftFix: 'draft the fix',
  Contract: 'write the contract',
  Stop: 'confirm the stop',
  Interference: 'handle the interference',
}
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
): string => {
  const step = availableSteps(project, project.owner, events, now).find((candidate) =>
    candidate.subject._tag === 'Task' && candidate.subject.task.key === task.key)
  // A dropped task's Stop step is the sender's settle, not a live stop to confirm.
  if (step) return task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined
    ? 'you report what was found'
    : 'you ' + NEXT_WORDS[step.for]
  if (task.reviewer._tag === 'Owner') return 'you review it'
  // A requested stop names the work it stops; a dropped task owes nobody once settled.
  if (task.phase._tag === 'Requested') return task.phase.work._tag === 'Review'
    ? 'the reviewer confirms the stop' : 'the assignee confirms the stop'
  if (task.phase._tag === 'Dropped' && unsettledAttempt(task) !== undefined)
    return 'the sender reports the finding'
  return OWES_WORDS[taskDuty(task)]
}

const DROP_FORM_CSS = `.task-drop-form { display:flex; flex-direction:column; align-items:stretch; gap:4px; }
.task-drop-form .field { flex:none; width:100%; min-width:0; margin:0 0 8px; }
.task-drop-form input, .task-drop-form textarea, .task-drop-form select { box-sizing:border-box; width:100%; }
.task-drop-form button { align-self:flex-start; }`

export const dropFindingFromForm = (
  tag: string, file: string, first: string, last: string, text: string,
): Result.Result<Of<typeof Found>, Refusal> => {
  const refusal = () => Result.fail(refuse('InvalidInput', Rationale.make('Use a valid file quote and safe, ordered line numbers.')))
  if (!/^\d+$/u.test(first) || !/^\d+$/u.test(last)) return refusal()
  const value = {
    _tag: tag,
    evidence: [{
      _tag: 'Quote', file: file.trim(),
      lines: { first: Number(first), last: Number(last) },
      text: text.trim(), source: { _tag: 'None' },
    }],
  }
  return Schema.is(Found)(value) ? Result.succeed(value) : refusal()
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
    <p>${previous.result.summary}</p>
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
  current && evidence._tag === 'Quote' ? current.get(evidence.file) : undefined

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

// Dropping a started task reports what its attempt left, so the drop input carries
// the same finding a later result would, with the observation that proves it: the
// file and line the sender looked at, and what they saw there.
function DropInput({ requiresFound, requireWhy = true, action, onSubmit }: {
  readonly requiresFound: boolean
  readonly requireWhy?: boolean
  readonly action: 'Drop task' | 'Request drop' | 'Report the finding'
  readonly onSubmit: (why: string, found?: Of<typeof Found>) => Promise<void>
}) {
  const [why, setWhy] = useState('')
  const [found, setFound] = useState<Of<typeof Found>['_tag'] | ''>('')
  const [file, setFile] = useState('')
  const [first, setFirst] = useState('1')
  const [last, setLast] = useState('1')
  const [text, setText] = useState('')
  const [saving, setSaving] = useState(false)
  const finding = found === '' ? undefined : dropFindingFromForm(found, file, first, last, text)
  const ready = (!requireWhy || why.trim().length > 0) &&
    (!requiresFound || (finding !== undefined && Result.isSuccess(finding)))
  const hasFindingInput = found !== '' || file !== '' || text !== '' || first !== '1' || last !== '1'
  return html`<form class="review-input task-drop-form" onSubmit=${async (event: Event) => {
    event.preventDefault()
    if (!ready || saving) return
    setSaving(true)
    try {
      await onSubmit(why.trim(), requiresFound && finding && Result.isSuccess(finding) ? finding.success : undefined)
    } finally { setSaving(false) }
  }}>
    <style>${DROP_FORM_CSS}</style>
    ${requiresFound ? html`<label class="field">What did this attempt find?
      <select value=${found} onChange=${(e: Event) => setFound((e.currentTarget as HTMLSelectElement).value as Of<typeof Found>['_tag'] | '')}>
        <option value="">Choose a finding</option>
        <option value="Finished">Finished</option>
        <option value="NotStarted">NotStarted</option>
        <option value="Partly">Partly</option>
      </select></label>
      <label class="field">File you looked at
        <input aria-label="File you looked at" value=${file}
          onInput=${(e: Event) => setFile((e.currentTarget as HTMLInputElement).value)} /></label>
      <label class="field">First line
        <input aria-label="First line" value=${first}
          onInput=${(e: Event) => setFirst((e.currentTarget as HTMLInputElement).value)} /></label>
      <label class="field">Last line
        <input aria-label="Last line" value=${last}
          onInput=${(e: Event) => setLast((e.currentTarget as HTMLInputElement).value)} /></label>
      <label class="field">What it showed
        <textarea rows="2" aria-label="What it showed" value=${text}
          onInput=${(e: Event) => setText((e.currentTarget as HTMLTextAreaElement).value)} /></label>
      ${hasFindingInput && finding && Result.isFailure(finding)
        ? html`<p class="error" role="alert">${finding.failure.why}</p>` : null}` : null}
    ${requireWhy ? html`<label class="field">Why drop this task?
      <textarea rows="2" aria-label="Why drop this task?" value=${why}
        onInput=${(e: Event) => setWhy((e.currentTarget as HTMLTextAreaElement).value)} /></label>` : null}
    <button class="btn primary" disabled=${saving || !ready}>${action}</button>
  </form>`
}
export const dropInput = (props: Parameters<typeof DropInput>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${DropInput} ...${props} key=${key} />`

// A stage the owner reviews takes the owner's ordinary task review facts on the page.
export const humanReviewFor = (project: Project, task: Task) => {
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Waiting') return undefined
  return task.reviewer._tag === 'Owner' ? project.owner : undefined
}

// The owner's coordination controls (drop, take as is) stay off the card while the owner
// reviews the stage: that card owes ordinary review facts, not an owner decision.
export const ownerCoordinates = (project: Project, task: Task): boolean =>
  taskMembership(project, task) === 'Current' && senderOf(project, task)?._tag === 'Human' &&
  task.reviewer._tag !== 'Owner'

// The page form's facts: one outcome for every pinned prompt criterion, and an optional
// finding with the same quoted evidence.
export const humanReviewFacts = (
  project: Project, task: Task, verdict: 'Holds' | 'Breaks',
  evidence: {
    readonly _tag: 'Quote'
    readonly file: string
    readonly lines: { readonly first: number; readonly last: number }
    readonly text: string
    readonly source: { readonly _tag: 'None' }
  },
  finding = '',
) => Schema.decodeUnknownResult(TaskReviewFacts)({
  outcomes: taskPromptCriteria(project, task).map((criterion) => ({ _tag: verdict, criterion, evidence })),
  findings: finding.trim() === '' ? [] : [{ text: Rationale.make(finding.trim()), evidence }],
})

// A stage whose reviewer role is served by the project owner takes the owner's ordinary task
// review facts on the page. The quote is a passage in the reported result; the verdict applies
// to every pinned prompt criterion, and an optional finding carries the owner's reason.
function HumanReviewInput({ project, task, submit }: {
  readonly project: Project
  readonly task: Task
  readonly submit: (submission: Submission) => Promise<ProposalReply>
}) {
  const phase = task.phase
  const result = phase._tag === 'Reviewing' && phase.result._tag === 'Attempt' ? phase.result : undefined
  const file = result?.files[0]
  const contents = file === undefined ? '' : file.image._tag === 'Present' ? file.image.contents : file.image.previousContents
  const changed = file?.changed[0]
  const defaultText = changed === undefined ? '' : contents.split('\n').slice(changed.first - 1, changed.last).join('\n')
  const [verdict, setVerdict] = useState<'Holds' | 'Breaks'>('Holds')
  const [path, setPath] = useState(file?.path ?? '')
  const [first, setFirst] = useState(String(changed?.first ?? 1))
  const [last, setLast] = useState(String(changed?.last ?? 1))
  const [text, setText] = useState(defaultText)
  const [finding, setFinding] = useState('')
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<Refusal | null>(null)
  if (file === undefined)
    return html`<p class="muted">This stage has no result file to cite. Report its review facts with the review command.</p>`
  const send = async (event: Event) => {
    event.preventDefault()
    if (saving) return
    const firstLine = Number(first)
    const lastLine = Number(last)
    if (!path.trim() || !text.trim() || !Number.isSafeInteger(firstLine) || !Number.isSafeInteger(lastLine) ||
        firstLine < 1 || lastLine < firstLine) {
      setFailure(refuse('InvalidEvidence', Rationale.make('Cite a file and a safe, ordered line range.')))
      return
    }
    const evidence = {
      _tag: 'Quote' as const, file: path.trim(), lines: { first: firstLine, last: lastLine },
      text: text.trim(), source: { _tag: 'None' as const },
    }
    const facts = humanReviewFacts(project, task, verdict, evidence, finding)
    if (Result.isFailure(facts)) {
      setFailure(refuse('InvalidEvidence', Rationale.make('Cite a passage in the result for the review facts.')))
      return
    }
    setSaving(true)
    try {
      const reply = await submit({ read: project.read, line: 'Task', key: task.key, move: 'review',
        input: { members: [{ task: task.key, facts: facts.success }] } })
      setFailure(Result.isFailure(reply) ? reply.failure : null)
    } finally { setSaving(false) }
  }
  return html`<form class="review-input human-review" aria-label="Human review" onSubmit=${send}>
    <h4>Review this stage</h4>
    <label class="field">Verdict
      <select aria-label="Verdict" value=${verdict}
        onChange=${(event: Event) => setVerdict((event.currentTarget as HTMLSelectElement).value === 'Breaks' ? 'Breaks' : 'Holds')}>
        <option value="Holds">Holds</option><option value="Breaks">Breaks</option>
      </select></label>
    <label class="field">Evidence file
      <input aria-label="Evidence file" value=${path}
        onInput=${(event: Event) => setPath((event.currentTarget as HTMLInputElement).value)} /></label>
    <label class="field">First line
      <input aria-label="First line" value=${first}
        onInput=${(event: Event) => setFirst((event.currentTarget as HTMLInputElement).value)} /></label>
    <label class="field">Last line
      <input aria-label="Last line" value=${last}
        onInput=${(event: Event) => setLast((event.currentTarget as HTMLInputElement).value)} /></label>
    <label class="field">Evidence text
      <textarea aria-label="Evidence text" rows="2" value=${text}
        onInput=${(event: Event) => setText((event.currentTarget as HTMLTextAreaElement).value)} /></label>
    <label class="field">Finding (optional, raises for guidance)
      <textarea aria-label="Finding" rows="2" value=${finding}
        onInput=${(event: Event) => setFinding((event.currentTarget as HTMLTextAreaElement).value)} /></label>
    <button class="btn primary" disabled=${saving}>Submit review</button>
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
  </form>`
}
export const humanReviewInput = (props: Parameters<typeof HumanReviewInput>[0], key?: string | number): ReturnType<typeof html> =>
  html`<${HumanReviewInput} ...${props} key=${key} />`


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

function TaskPanel({ task, project, history, events, submit }: {
  readonly task: Task
  readonly project: Project
  readonly history: History
  readonly events: readonly StoredEvent[]
  readonly submit: ((submission: Submission) => Promise<ProposalReply>) | null
}) {
  const { phase } = task
  const [failure, setFailure] = useState<Refusal | null>(null)
  const [budgetTokens, setBudgetTokens] = useState('')
  const [budgetMinutes, setBudgetMinutes] = useState('')
  const addBudget = async () => {
    if (!submit) return
    const rawTokens = budgetTokens.trim()
    const rawMinutes = budgetMinutes.trim()
    const tokens = Number(rawTokens)
    const minutes = Number(rawMinutes)
    if ((rawTokens !== '' && (!Number.isSafeInteger(tokens) || tokens < 1)) ||
        (rawMinutes !== '' && (!Number.isSafeInteger(minutes) || minutes < 1)) ||
        (rawTokens === '' && rawMinutes === '')) {
      setFailure(refuse('InvalidInput', Rationale.make('Add a positive token or minute amount to extend the budget.')))
      return
    }
    // The checked factory is the only shape the journal accepts; a blank field is Unlimited.
    const input = addBudgetInput.make({
      value: {
        tokens: rawTokens === '' ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: TokenCount.make(tokens) },
        minutes: rawMinutes === '' ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: BudgetMinutes.make(minutes) },
      },
    })
    const result = await submit({ line: 'Task', key: task.key, read: project.read, move: 'addBudget', input })
    setFailure(Result.isFailure(result) ? result.failure : null)
  }
  const choose = async (move: 'takeAsIs' | 'drop', why: string, found?: Of<typeof Found>) => {
    if (!submit) return
    const line = { line: 'Task' as const, key: task.key, read: project.read }
    if (move === 'drop' && phase._tag === 'Dropped') {
      // A dropped task's move is the missing finding itself; the recorded reason stands.
      if (found === undefined) {
        setFailure(refuse('InvalidInput', Rationale.make('Report the finding that settles the drop.')))
        return
      }
      const result = await submit({ ...line, move, input: { why: phase.why, found } })
      setFailure(Result.isFailure(result) ? result.failure : null)
      return
    }
    const result = move === 'takeAsIs'
      ? await submit({ ...line, move, input: { why: Rationale.make(why) } })
      : await submit({ ...line, move, input: { why: Rationale.make(why), found: found ?? { _tag: 'None' } } })
    setFailure(Result.isFailure(result) ? result.failure : null)
  }
  const admission = phase._tag === 'Sent' ? taskAdmission(project, task) : undefined
  const parent = parentOf(project, task.key)
  const contract = parent ? applicableContract(project, parent, project.read) : undefined
  const current = taskMembership(project, task) === 'Current'
  const pending = taskDropRequest(task)
  // A dropped task still owes the finding that settles it; that is the same drop act.
  const drop = phase._tag === 'Dropped'
    ? unsettledAttempt(task) === undefined ? 'Unavailable' : 'Immediate'
    : taskDropDisposition(project, task)
  const raised = phase._tag === 'Raised' ? phase : undefined
  // A quiet run with a minute budget ticks against the current clock, not only the last
  // journal event, so a spent run surfaces its Add budget form without waiting for a write.
  const budgetRoot = runRoot(project, task)
  const hasMinuteBudget = runBudgetFact(budgetRoot)?.minutes._tag === 'Limited'
  const [now, setNow] = useState<Of<typeof Timestamp>>(() => DateTime.makeUnsafe(Date.now()))
  useEffect(() => {
    if (!hasMinuteBudget) return
    setNow(DateTime.makeUnsafe(Date.now()))
    const timer = setInterval(() => setNow(DateTime.makeUnsafe(Date.now())), 5_000)
    return () => clearInterval(timer)
  }, [hasMinuteBudget])
  // The run's effective limit: the owner may add only to a dimension the run limits, either
  // on a Budget raise or on a spent, unraised root run (Sent, Working, Split).
  const rootBudget = parentOf(project, task.key) === undefined &&
    (phase._tag === 'Sent' || phase._tag === 'Working' || phase._tag === 'Split') &&
    runBudgetFact(task) !== undefined
    ? runBudgetStatus(project, task, events ?? [], now, history) : undefined
  const spentUnraised = rootBudget?.spent._tag === 'Used'
  const budgetLimit = raised && raisedReason(raised) === 'Budget'
    ? runBudgetStatus(project, task, events ?? [], now, history).limit
    : spentUnraised ? rootBudget.limit : undefined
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
  const sender = senderOf(project, task)
  // Only the task's sender may drop it or report the finding that settles a drop. A root
  // task's sender is the owner; a child's sender is the parent role's staff, so the owner must
  // not be offered a form their submission would refuse as WrongActor. While the owner is the
  // assigned Human reviewer, the card owes review facts instead of coordination controls.
  const reviewing = humanReviewFor(project, task)
  const ownerMayAct = ownerCoordinates(project, task)
  const senderStaff = current && sender?._tag === 'Staff' ? staffByKey(project, sender.key) : undefined
  const senderAction = phase._tag === 'Dropped' ? 'report the finding'
    : drop === 'Request' ? 'request the drop' : 'drop this task'
  const priorCompletions = [...history.values()].filter((completion) => completion.task === task.key)
    .map((completion) => completion.result)
    .sort((left, right) => left.doneIn - right.doneIn)
  return html`<article class=${parentOf(project, task.key) ? 'card task inside' : 'card task'} aria-label=${task.name} id=${task.key}>
    <div class="card-head"><strong class="task-title">${task.name}</strong>
      <span class=${`state ${phase._tag.toLowerCase()}`}>${phase._tag === 'ReadyToReview' ? 'Ready to review' : phase._tag}</span>
    </div>
    <div class="card-body">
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
    <p class="desc">${task.goal}</p>
    <p class="for">for ${roleOf(project, taskRole(task))?.name ?? taskRole(task)} · next: ${taskNextWords(project, task, events ?? [], now)}
      ${waitReasonChip({ project, task, events })}</p>
    ${(() => {
      const root = runRoot(project, task)
      const run = root.facts.filter(({ name }) => name === 'budget' || name === 'concurrency' || name === 'mode')
      if (run.length === 0) return null
      const meter = events === undefined || runBudgetFact(root) === undefined ? undefined : runBudgetStatus(project, task, events, now, history)
      const limitWords = meter === undefined ? '' : [
        meter.limit.tokens._tag === 'Limited' ? `${meter.limit.tokens.max} tokens` : 'unlimited tokens',
        meter.limit.minutes._tag === 'Limited' ? `${meter.limit.minutes.max}m` : 'unlimited minutes',
      ].join(' · ')
      return html`<p class="run-facts">
        ${run.map(({ name, value }) => `${name}=${factValueWords(value)}`).join(' · ')}
        ${meter === undefined ? null
          : ` · budget ${meter.used.tokens} tokens, ${meter.used.minutes}m used · limit ${limitWords}${meter.spent._tag === 'Used' ? ' spent' : ''}`}
      </p>`
    })()}
    <details>
      <summary>Task brief</summary>
      <p>${task.direction.value.name} · version ${task.direction.number}</p>
      <p>Responsibility version ${task.responsibility.number}</p>
      <ol aria-label="Direction stages">${task.direction.value.stages.map((stage, index) => html`<li key=${index}>
        ${stage.name} · ${roleOf(project, stage.role)?.name ?? stage.role} · reviewer ${stage.reviewer._tag === 'Owner' ? 'Owner' : roleOf(project, stage.reviewer.key)?.name ?? stage.reviewer.key} · ${stage.work}
      </li>`)}</ol>
      ${taskReviewCriteria(project, task).map((rule, index) => html`<p key=${index}>${taskCriterionWords(project, task, rule)} · ${rule.text}</p>`)}
    </details>
    ${admission === 'Predecessor' ? html`<p>Waiting for the preceding part.</p>` : null}
    ${admission === 'Contract' ? html`<p>Waiting for the parent’s accepted contract.</p>` : null}
    ${recheck ? html`<section aria-label="To check">
      <h4>Recheck · Done at ${recheck.result.doneIn} · direction version ${recheck.direction.number}</h4>
      <ul aria-label="Criteria to check">${recheck.changed.map((criterion, index) =>
        html`<li key=${'check-' + index}>To check · ${taskCriterionWords(project, task, criterion)} · ${criterion.text}</li>`)}</ul>
      ${recheck.removed.length ? html`<ul aria-label="Removed criteria">${recheck.removed.map((criterion, index) =>
        html`<li key=${'removed-' + index}>Removed · ${taskCriterionWords(project, task, criterion)} · ${criterion.text}</li>`)}</ul>` : null}
      <p>${recheck.unaffected.length} unaffected outcome${recheck.unaffected.length === 1 ? '' : 's'} kept.</p>
    </section>` : null}
    ${contract ? html`<section aria-label="Parent contract">
      <h4>Contract · version ${contract.number} · accepted in event ${contract.acceptedIn}</h4>
      <ul>${contract.value.promises.map((promise) => html`<li>${promise}</li>`)}</ul>
      <p class="muted">Basis · ${contractBasisWords(project, contract.value.basis)}</p>
    </section>` : null}
    ${task.work._tag === 'Parent' && contracts.length ? html`<section aria-label="Contracts this review checks">
      <h4>Contracts this review checks</h4>
      <ul>${contracts.map((criterion, index) => html`<li key=${'contract-' + index}>${taskCriterionWords(project, task, criterion)} · ${criterion.text}</li>`)}</ul>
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
        const role = child?.role
        return html`<li key=${part.task}>
        <strong>${child?.name ?? part.task}</strong> · ${role ? roleOf(project, role)?.name ?? role : part.task} · ${part.order._tag}
        ${part.order._tag === 'Serial' ? html`<span> · after ${part.order.after.map((key) => project.tasks.get(key)?.name ?? key).join(', ')} (${part.order.needs})</span>` : null}
        <span> · ${part.why}</span>
        ${child?.facts.length ? html`<span> · ${child.facts.map(({ name, value }) => name + '=' + factValueWords(value)).join(', ')}</span>` : null}
      </li>`
      })}</ol>
    </section>` : null}
    ${carried.length ? html`<section aria-label="Carried results">
      <h4>Carried from the basis run</h4>
      <ol>${carried.map((part) => html`<li key=${part.key}>
        <strong>${part.name}</strong> · ${part.key} · Done at ${part.changedIn}
        ${part.phase._tag === 'Done' && part.phase.result._tag === 'Attempt'
          ? html`<p>${part.phase.result.summary}</p>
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
    ${priorCompletions.length ? html`<details class="task-history">
      <summary>Earlier results from the journal · ${priorCompletions.length}</summary>
      ${priorCompletions.map((completion) => html`<section key=${completion.doneIn} aria-label=${`Result completed at ${completion.doneIn}`}>
        <h4>Done at ${completion.doneIn} · reported at ${completion.result.reportedIn}</h4>
        ${completion.result._tag === 'Attempt' ? html`<p>${completion.result.summary}</p>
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
      <p>${result.summary}</p>
      ${result.found._tag === 'None' ? null : html`<p>Found: ${result.found._tag}</p>
        ${result.found.evidence.map((evidence, index) => reviewEvidence({ evidence }, index))}`}
      ${result.state._tag === 'None' ? null : html`<p>Item state · ${itemStateWords(result.state)}</p>`}
      ${result.files.map((file) => fileResult({ file }, file.path))}
    </section>` : null}
    ${phase._tag === 'ReadyToReview' ? html`<p role="status">Waiting for committed command outcomes.</p>` : null}
    ${outcomes?.map((outcome, index) => html`<details key=${index}>
      <summary>${taskCriterionWords(project, task, outcome.criterion)} · ${outcome._tag}${outcome.evidence._tag === 'CommandOutput' ? ' · exit ' + outcome.evidence.exit : ''}</summary>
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
          ${raised.fix.assessment.missed === 'MovingArtifact' ? html`<p>Follow the app’s directions for a moving target.</p>` : null}`}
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
      ${submit && current && takeAsIsEligibility(raised) === 'Allowed' ? html`
        ${reviewInput({ label: 'Why accept the finished result?', action: 'Take as is', onSubmit: (why: string) => choose('takeAsIs', why) })}
      ` : null}
    </section>` : null}
    ${submit && current && budgetLimit && (raised && raisedReason(raised) === 'Budget' || spentUnraised) ? html`
      <form class="review-input" onSubmit=${async (event: Event) => { event.preventDefault(); await addBudget() }}>
        ${budgetLimit.tokens._tag === 'Limited' ? html`<label class="field">Tokens to add
          <input aria-label="Tokens to add" value=${budgetTokens}
            onInput=${(event: Event) => setBudgetTokens((event.currentTarget as HTMLInputElement).value)} /></label>` : null}
        ${budgetLimit.minutes._tag === 'Limited' ? html`<label class="field">Minutes to add
          <input aria-label="Minutes to add" value=${budgetMinutes}
            onInput=${(event: Event) => setBudgetMinutes((event.currentTarget as HTMLInputElement).value)} /></label>` : null}
        <button type="submit">Add budget</button>
      </form>
    ` : null}
    ${pending ? html`<p role="status">${pending.reason._tag === 'Budget'
      ? `Stop requested · run budget spent · ${pending.why}`
      : `Stop requested · dropped by sender · ${pending.why}`}</p>` : null}
    ${submit && drop !== 'Unavailable' && ownerMayAct ? html`
      ${dropInput({ requiresFound: dropRequiresFinding(project, task),
        requireWhy: phase._tag !== 'Dropped',
        action: phase._tag === 'Dropped' ? 'Report the finding'
          : drop === 'Request' ? 'Request drop' : 'Drop task',
        onSubmit: (why: string, found?: Of<typeof Found>) => choose('drop', why, found) })}
    ` : null}
    ${submit && drop !== 'Unavailable' && !ownerMayAct && senderStaff
      ? html`<p class="muted" role="status">Only the sender, ${senderStaff.name}, can ${senderAction}.</p>` : null}
    ${submit && reviewing ? humanReviewInput({ project, task, submit }) : null}
    ${failure ? html`<p role="alert">${failure.why}</p>` : null}
    ${phase._tag === 'Done' && phase.accepted._tag === 'Owner' ? html`<p>Taken as is · ${phase.accepted.why}</p>` : null}
    ${phase._tag === 'Dropped' ? html`<p>${phase.why}</p>
      ${phase.found._tag === 'None' ? null : html`<p>Found: ${phase.found._tag}</p>
        ${phase.found.evidence.map((evidence, index) => reviewEvidence({ evidence }, index))}`}` : null}
    </div>
  </article>`
}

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
