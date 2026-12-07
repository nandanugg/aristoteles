// Brief 10 S3, strengthened by Brief 11 S2: the model defines each shared task answer once
// (`core/model/lines.qnt`, `derivation`); every state of every derivation witness is replayed
// against every code derivation for that answer. A mismatch names the check/kind, state,
// action, question, model answer, code answer, code derivation and the state's case facts.
// Each witness state is also driven through its own shown moves (`applyTaskMove`, or the real
// proposal move for a contract/fix step) and folded, and the four answers are re-derived at
// the resulting state. The four model mutants, the four whole-answer code mutations and six
// single-path drifts prove the comparison catches both a changed answer and one changed path.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Effect, Result } from 'effect'
import { open, withJournal } from '../../../../src/store/project.probe.ts'
import { toWorking } from '../../../../src/store/task.probe.ts'
import {
  taskAdmission, taskDutyOf, taskMembership, taskStart, unsettledAttempt, attemptToObserve, attemptToDrop,
  dropRequiresFinding, ownerWaits, waitReasonWords,
} from './imports.probe.ts'
import { taskDropDisposition } from '../../../schema/project.ts'
import { waitReason } from '../waits.ts'
import { readTrace, record, registeredChecks } from './driver.ts'
import { decodeFacts, fixtureFor, BLOCKER, PARENT, SUBJECT, type Facts } from './derivation-fixture.ts'
import { codeAuthorities, codeParties, codePossible, expectConsistent, stepParties } from './derivation.probe.ts'
import { availableSteps, nextStep, type AvailableStep } from '../next-step.ts'
import { drive, foldTask, shownSteps } from './derivation-drive.probe.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const checks = ['derivationUnsettled', 'derivationOwes', 'derivationAdmission', 'derivationWait'] as const
type Check = (typeof checks)[number]
const kinds = ['success', 'fault', 'mutant'] as const
type Kind = (typeof kinds)[number]
const modelFile = (check: string) => join(root, 'core/model/checks', check + '.qnt')
const modelRevision = (check: Check) => {
  const revision = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, 'model-revision.ts'), modelFile(check)], { cwd: root },
  )
  if (revision.exitCode !== 0) throw new Error(revision.stderr.toString())
  return revision.stdout.toString().trim()
}
const traceOf = (check: Check, kind: Kind) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const party = (value: string): string => value === 'None' ? 'PartyNone' : 'Party' + value
const admission = (value: string): string => 'A' + value
const ref = (key: unknown): string =>
  String(key) === BLOCKER ? 'Blocker' : String(key) === SUBJECT ? 'Subject'
    : String(key) === PARENT ? 'Parent' : 'Other'
const attempt = (value: number | undefined) => value === undefined
  ? 'NoAttempt' : { tag: 'Attempted' as const, value: Number(value) }
const wait = (value: ReturnType<typeof waitReasonOf>): unknown => {
  switch (value._tag) {
    case 'Ready': return 'WReady'
    case 'Replaced': return 'WReplaced'
    case 'Predecessor': return { tag: 'WPredecessor', value: ref(value.task) }
    case 'Contract': return { tag: 'WContract', value: ref(value.parent) }
    case 'ReviewQueue': return 'WReviewQueue'
    case 'Capacity': return 'WCapacity'
    case 'Paused': return 'WPaused'
    case 'NoSession': return 'WNoSession'
    // The model has no owner wait; an owner-review state in a derivation witness is a
    // mismatch, never the undefined answer an unhandled tag used to produce.
    case 'WaitingForOwner': return 'WWaitingForOwner'
    case 'Unsettled': return { tag: 'WUnsettled', value: Number(value.attempt) }
    case 'Budget': return 'WBudget'
  }
}
const waitReasonOf = (project: Parameters<typeof taskDutyOf>[0], task: Parameters<typeof taskDutyOf>[1]) =>
  waitReason(project, task)

export type CodeAnswers = Readonly<Record<string, unknown>>
export type Mutation = 'None' | 'unsettledNone' | 'owesNone' | 'admissionReady' | 'waitReady' |
  'observeWorkFound' | 'dropReplacedRaw' | 'dropStartedPhases' | 'ownerPendingFix' |
  'observationReplaced' | 'waitCapacityFirst'

const codeAnswer = (
  check: Check, project: Parameters<typeof taskDutyOf>[0], task: Parameters<typeof taskDutyOf>[1],
  mutation: Mutation = 'None',
): CodeAnswers => {
  if (check === 'derivationUnsettled') {
    // The effective answer: a replaced task is off the line (own keeps the raw record for
    // history), and a dropped task's settle move asks the attempt its own record holds.
    const current = taskMembership(project, task) === 'Current'
    const own = attempt(unsettledAttempt(task))
    const effectiveObserve = current
      ? (task.phase._tag === 'Dropped' ? attempt(unsettledAttempt(task)) : attempt(attemptToObserve(project, task)))
      : 'NoAttempt'
    const effectiveDrop = current
      ? (task.phase._tag === 'Dropped' ? attempt(unsettledAttempt(task)) : attempt(attemptToDrop(project, task)))
      : 'NoAttempt'
    const answer = { own, observe: effectiveObserve, drop: effectiveDrop }
    if (mutation === 'unsettledNone') return { ...answer, own: 'NoAttempt' }
    // One code path drifts: only the raise's observe answer forgets that a Work raise's
    // found describes the earlier attempt; the drop answer stays right.
    if (mutation === 'observeWorkFound' && task.phase._tag === 'Raised' &&
        task.phase.cause._tag === 'Work' && task.phase.found._tag !== 'None' &&
        task.phase.attempt._tag === 'Attempted')
      return { ...answer, observe: 'NoAttempt' }
    // Only the replaced-task effective drop keeps the raw record; observe stays correct.
    if (mutation === 'dropReplacedRaw' && !current)
      return { ...answer, drop: attempt(unsettledAttempt(task)) }
    return answer
  }
  if (check === 'derivationOwes') {
    const answer = {
      owed: party(taskDutyOf(project, task)),
      parties: codeParties(project, task).map(party).sort(),
      possible: codePossible(project, task).map(party).sort(),
    }
    if (mutation === 'owesNone') return { ...answer, owed: 'PartyNone' }
    // Only the owner attribution of the sender's splice drifts; the sender stays possible.
    if (mutation === 'ownerPendingFix' && task.phase._tag === 'Raised' &&
        (task.phase.cause._tag === 'Work' ? task.phase.cause.reason
          : task.phase.cause._tag === 'Budget' ? 'Budget' : 'TooBig') === 'TooBig' &&
        [...project.proposals.values()].some(({ subject, phase }) =>
          subject._tag === 'Fix' && subject.task === task.key && phase._tag === 'Drafting'))
      return { ...answer, possible: answer.possible.filter((value) => value !== 'PartyOwner') }
    return answer
  }
  if (check === 'derivationAdmission') {
    const start = taskStart(project, task)
    const value = start.admission
    const explicit = taskAdmission(project, task, project.read)
    if (value !== explicit) throw new Error('taskAdmission differs from its explicit read')
    const observation = start.observation.map(ref).sort()
    const answer = {
      admission: admission(value), observationWait: observation,
      mayStart: start.mayStart === 'Ready',
    }
    if (mutation === 'admissionReady') return { ...answer, admission: 'AReady' }
    // Only the observation gate drifts back to the raw predecessor read; admission stays.
    if (mutation === 'observationReplaced' && taskMembership(project, task) !== 'Current') {
      const parent = [...project.tasks.values()].find(({ work }) => work._tag === 'Parent' &&
        work.partition.parts.some(({ task: key }) => key === task.key))
      const part = parent?.work._tag === 'Parent'
        ? parent.work.partition.parts.find(({ task: key }) => key === task.key) : undefined
      return { ...answer, observationWait: (part?.order._tag === 'Serial'
        ? part.order.after.map(ref) : []).sort() }
    }
    return answer
  }
  const answer = { reason: wait(waitReasonOf(project, task)) }
  if (mutation === 'waitReady') return { reason: 'WReady' }
  // Only the no-session/capacity order drifts: the paused branch is untouched. A waiting
  // review with no live session would answer Capacity if the branches were swapped.
  if (mutation === 'waitCapacityFirst' && task.phase._tag === 'Reviewing' &&
      task.phase.assignment._tag === 'Waiting' && waitReasonOf(project, task)._tag === 'NoSession')
    return { reason: 'WCapacity' }
  return answer
}

const canon = (value: unknown): string => {
  if (Array.isArray(value)) return JSON.stringify([...value].map(canon).sort())
  if (typeof value === 'object' && value !== null)
    return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map((key) =>
      [key, canon((value as Record<string, unknown>)[key])])))
  return JSON.stringify(value)
}

const derivations: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  derivationUnsettled: { own: 'unsettledAttempt', observe: 'attemptToObserve', drop: 'attemptToDrop' },
  derivationOwes: { owed: 'taskDutyOf', parties: 'taskLine by-duty set', possible: 'availableSteps' },
  derivationAdmission: {
    admission: 'taskAdmission', observationWait: 'observationWaits', mayStart: 'taskAdmission + observationWaits',
  },
  derivationWait: { reason: 'waitReason' },
}

// The code's second derivations of the same model answer. A primary field can agree while
// these disagree; that is how observe-vs-drop or a stale duty would be caught.
type Secondary = readonly [question: string, model: unknown, code: unknown, derivation: string]
const secondary = (
  check: Check, membership: string, answers: Readonly<Record<string, Plain>>,
  project: Parameters<typeof taskDutyOf>[0], task: Parameters<typeof taskDutyOf>[1],
  mutation: Mutation = 'None',
): Secondary | null => {
  if (check === 'derivationUnsettled') {
    const phase = task.phase._tag
    const requires = (candidate: Parameters<typeof taskDutyOf>[1]) =>
      mutation === 'dropStartedPhases' &&
        (candidate.phase._tag === 'ReadyToReview' || candidate.phase._tag === 'Reviewing')
        ? false : dropRequiresFinding(project, candidate)
    if (phase === 'Dropped') {
      // The effective drop gates membership: a Replaced Dropped is off the line and its
      // own record is history, so neither the wait nor the page asks a finding.
      const required = membership === 'CurrentMember' && answers.drop !== 'NoAttempt'
      if (requires(task) !== required)
        return ['unsettled.dropRequiresFinding', required, requires(task), 'dropRequiresFinding Dropped branch']
      if (membership === 'CurrentMember') {
        const expected = answers.drop === 'NoAttempt'
          ? { _tag: 'Ready' as const }
          : { _tag: 'Unsettled' as const, task: task.key, attempt: (answers.drop as { value: number }).value }
        const actual = waitReasonOf(project, task)
        if (canon(expected) !== canon(actual)) return ['unsettled.dropWait', expected, actual, 'waitReason Dropped branch']
      }
    }
    if (membership === 'CurrentMember' &&
        (phase === 'Sent' || phase === 'Raised' || phase === 'Split' ||
          phase === 'ReadyToReview' || phase === 'Reviewing')) {
      const expected = answers.drop !== 'NoAttempt'
      const actual = requires(task)
      // A Split parent's collection guard can make the drop unavailable rather than
      // immediate; only an immediate drop asks its finding here.
      const asks = phase !== 'Split' || taskDropDisposition(project, task) === 'Immediate'
      if (asks && expected !== actual)
        return ['unsettled.dropRequiresFinding', expected, actual, 'dropRequiresFinding immediate drop']
    }
  }
  if (check === 'derivationOwes') {
    const expected = (answers.possible as readonly string[]).includes('PartyOwner')
    const actual = ownerWaits(project, project.owner).some((row) =>
      row.subject._tag === 'Task' && row.subject.task.key === task.key)
    if (expected !== actual) return ['owes.ownerWaits', expected, actual, 'ownerWaits']
    // The shipped head is the first entry of the one due-step list, for every authority.
    // A step whose subject is this task must name a party the model says is possible.
    const keyOf = (subject: AvailableStep['subject']): string =>
      subject._tag === 'Task' ? subject.task.key
        : subject._tag === 'Question' ? subject.question.key
          : subject._tag === 'Proposal' ? subject.proposal.key : subject.act.key
    for (const authority of codeAuthorities(project, task)) {
      const head = availableSteps(project, authority)[0]
      const selection = nextStep(project, authority, [], project.read)
      if (head === undefined) {
        if (selection._tag !== 'Awaiting')
          return ['owes.nextStep', 'Awaiting', selection._tag, 'nextStep head']
        continue
      }
      if (selection._tag !== 'Available' || selection.for !== head.for ||
          selection.subject._tag !== head.subject._tag || keyOf(selection.subject) !== keyOf(head.subject))
        return ['owes.nextStep', `${head.for}:${keyOf(head.subject)}`,
          selection._tag === 'Available' ? `${selection.for}:${keyOf(selection.subject)}` : selection._tag,
          'nextStep head of availableSteps']
      if (head.subject._tag === 'Task' && head.subject.task.key === task.key) {
        const named = stepParties(project, task, head).map(party)
        const possible = answers.possible as readonly string[]
        if (!named.every((value) => possible.includes(value)))
          return ['owes.nextStepParty', possible, named, 'nextStep party in possible']
      }
    }
  }
  if (check === 'derivationAdmission') {
    const admission = answers.admission as string
    const expected = admission === 'AReplaced' ? 'Replaced'
      : admission === 'AContract' ? 'Contract'
        : admission === 'APredecessor' ? 'Predecessor'
          : (answers.observationWait as readonly string[]).length > 0 ? 'Predecessor' : 'Ready'
    const actual = waitReasonOf(project, task)._tag
    if (expected !== actual) return ['admission.waitBranch', expected, actual, 'waitReason admission branch']
  }
  if (check === 'derivationWait') {
    const expected = answers.reason !== 'WReady'
    const actual = waitReasonWords(project, task) !== null
    if (expected !== actual) return ['wait.words', expected, actual, 'waitReasonWords']
  }
  return null
}

const derivationLabel = (
  check: Check, question: string, project: Parameters<typeof taskDutyOf>[0],
  task: Parameters<typeof taskDutyOf>[1],
): string => {
  if (check !== 'derivationUnsettled') return derivations[check]![question]!
  if (question === 'own') return 'unsettledAttempt'
  const membership = taskMembership(project, task)
  if (membership !== 'Current') return `taskMembership gate (effective ${question})`
  if (task.phase._tag === 'Dropped') return `unsettledAttempt (effective ${question})`
  return question === 'observe' ? 'attemptToObserve' : 'attemptToDrop'
}

const firstMismatch = (
  check: Check, kind: Kind, step: { readonly action: string }, index: number, facts: Facts,
  answers: Readonly<Record<string, Plain>>, project: Parameters<typeof taskDutyOf>[0],
  task: Parameters<typeof taskDutyOf>[1], mutation: Mutation = 'None',
): string | null => {
  const code = codeAnswer(check, project, task, mutation)
  for (const [question, model] of Object.entries(answers)) {
    const actual = code[question]
    if (canon(model) === canon(actual)) continue
    return `Derivation differs at ${check}/${kind} state ${index} (${step.action}): ` +
      `${check === 'derivationWait' ? 'wait' : check.slice('derivation'.length).toLowerCase()}.${question} ` +
      `model ${JSON.stringify(model)} code ${JSON.stringify(actual)} ` +
      `(${derivationLabel(check, question, project, task)}) facts ${JSON.stringify(facts)}`
  }
  const derived = secondary(check, facts.membership, answers, project, task, mutation)
  if (derived !== null)
    return `Derivation differs at ${check}/${kind} state ${index} (${step.action}): ` +
      `${derived[0]} model ${JSON.stringify(derived[1])} code ${JSON.stringify(derived[2])} ` +
      `(${derived[3]}) facts ${JSON.stringify(facts)}`
  return null
}

const replay = (check: Check, kind: Kind, mutation: Mutation = 'None') =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* toWorking(journal)).state
    const build = fixtureFor(project)
    const trace = traceOf(check, kind)
    expect(trace.modelRevision).toBe(modelRevision(check))
    const mismatches: string[] = []
    for (const [index, step] of trace.states.entries()) {
      const facts = decodeFacts(record(step.state.facts!))
      const answers = record(step.state.answers!)
      const { project: state, task } = build(facts)
      const mismatch = firstMismatch(check, kind, step, index, facts, answers, state, task, mutation)
      if (mismatch !== null) mismatches.push(mismatch)
      if (kind !== 'mutant' && mismatch !== null) throw new Error(mismatch)
      if (kind === 'mutant' && mismatch !== null) break
    }
    return mismatches
  }))))

for (const check of checks) for (const kind of kinds)
  test(`${check} ${kind} witness matches the code`, async () => {
    const mismatches = await replay(check, kind)
    if (kind === 'mutant') {
      expect(mismatches.length).toBeGreaterThan(0)
      const prefix = check === 'derivationUnsettled' ? 'unsettled.'
        : check === 'derivationOwes' ? 'owes.'
          : check === 'derivationAdmission' ? 'admission.' : 'wait.reason'
      expect(mismatches[0]).toContain(prefix)
      return
    }
    expect(mismatches).toEqual([])
  })

// The post-fold answers. A move does not change membership, the parent partition or the
// session facts, so admission/observation/mayStart are the pre-state model answers; the
// Owes answers are looked up in the derivationOwes witness for the task's phase and
// possible-relevant facts. The lookup is a model answer, not a second derivation.
const phaseKey = (tag: string): string => tag === 'Sent' ? 'DSent' : tag === 'Working' ? 'DWorking'
  : tag === 'ReadyToReview' ? 'DReadyToReview' : tag === 'Reviewing' ? 'DReviewing'
    : tag === 'Done' ? 'DDone' : tag === 'Split' ? 'DSplit' : tag === 'Raised' ? 'DRaised'
      : tag === 'Requested' ? 'DRequested' : 'DDropped'
const droppedSettled = (task: Parameters<typeof taskDutyOf>[1]): boolean => {
  const { phase } = task
  if (phase._tag !== 'Dropped') return false
  if (phase.found._tag !== 'None') return true
  return phase.observed._tag === 'Present' && phase.lastAttempt._tag === 'Attempted' &&
    Number(phase.observed.result.attempt.number) === Number(phase.lastAttempt.number)
}
const owesFactKey = (
  facts: Facts, phase: string, membership: string, work: string,
  reviewWaiting: boolean, settled: boolean,
): string => {
  const key: Record<string, unknown> = { phase, membership }
  if (phase === 'DSent') Object.assign(key, {
    parent: facts.parent, order: facts.order, prior: facts.prior, contract: facts.contract,
    assigneeSession: facts.assigneeSession, senderLive: facts.senderLive,
  })
  if (phase === 'DWorking') key.assigneeSession = facts.assigneeSession
  if (phase === 'DReviewing') Object.assign(key, {
    reviewWaiting, reviewerSession: facts.reviewerSession, capacity: facts.capacity, queue: facts.queue,
  })
  if (phase === 'DRaised') Object.assign(key, {
    reason: facts.reason, taskWork: facts.taskWork, fixPending: facts.fixPending, fixDue: facts.fixDue,
    contractFixDue: facts.contractFixDue, ownerEligible: facts.ownerEligible,
    senderHuman: facts.senderHuman, senderLive: facts.senderLive,
  })
  if (phase === 'DRequested') Object.assign(key, {
    work, assigneeSession: facts.assigneeSession, reviewerSession: facts.reviewerSession,
  })
  if (phase === 'DDropped') key.settled = settled
  return JSON.stringify(key)
}
const oracleOwesKey = (facts: Facts): string => owesFactKey(
  facts, facts.phase, facts.membership, facts.work, facts.reviewWaiting,
  facts.found || (facts.observed !== 'NoCarry' && facts.own !== 'NoAttempt' &&
    Number(facts.observed.value) === Number(facts.own.value)),
)
const foldedOwesKey = (
  facts: Facts, task: Parameters<typeof taskDutyOf>[1], membership: string,
): string => {
  const { phase } = task
  return owesFactKey(
    facts, phaseKey(phase._tag), membership,
    phase._tag === 'Requested' ? (phase.work._tag === 'Review' ? 'WorkReview' : 'WorkAttempt') : facts.work,
    phase._tag === 'Reviewing' && phase.assignment._tag === 'Waiting', droppedSettled(task),
  )
}
const admissionFactKey = (facts: Facts, membership: string): string => JSON.stringify({
  membership, parent: facts.parent, order: facts.order, prior: facts.prior,
  contract: facts.order === 'Parallel' ? facts.contract : false,
})

const postFoldMismatch = (
  check: Check, step: { readonly action: string }, index: number, facts: Facts,
  folded: Parameters<typeof taskDutyOf>[0], task: Parameters<typeof taskDutyOf>[1],
  shown: AvailableStep,
  owesOracle: ReadonlyArray<{ readonly facts: Facts; readonly answers: Readonly<Record<string, Plain>> }>,
  admissionOracle: ReadonlyArray<{ readonly facts: Facts; readonly answers: Readonly<Record<string, Plain>> }>,
): string | null => {
  const membership = taskMembership(folded, task) === 'Current' ? 'CurrentMember' : 'ReplacedMember'
  const owesKey = foldedOwesKey(facts, task, membership)
  const owes = owesOracle.find((row) => oracleOwesKey(row.facts) === owesKey)
  if (owes === undefined)
    return `Derivation differs after ${check}/success state ${index} (${step.action}) ${shown.for}: ` +
      `owes.possible no model case (post-fold owes) facts ${owesKey}`
  const modelOwes = {
    owed: owes.answers.owed,
    parties: [...(owes.answers.parties as readonly string[])].sort(),
    possible: [...(owes.answers.possible as readonly string[])].sort(),
  }
  const codeOwes = {
    owed: party(taskDutyOf(folded, task)),
    parties: codeParties(folded, task).map(party).sort(),
    possible: codePossible(folded, task).map(party).sort(),
  }
  for (const field of ['owed', 'parties', 'possible'] as const)
    if (canon(modelOwes[field]) !== canon(codeOwes[field]))
      return `Derivation differs after ${check}/success state ${index} (${step.action}) ${shown.for}: ` +
        `owes.${field} model ${JSON.stringify(modelOwes[field])} code ${JSON.stringify(codeOwes[field])} ` +
        `(post-fold owes) facts ${owesKey}`
  const admissionKey = admissionFactKey(facts, membership)
  const admission = admissionOracle.find((row) => admissionFactKey(row.facts, row.facts.membership) === admissionKey)
  if (admission === undefined)
    return `Derivation differs after ${check}/success state ${index} (${step.action}) ${shown.for}: ` +
      `admission.mayStart no model case (post-fold admission) facts ${admissionKey}`
  const start = taskStart(folded, task)
  const modelAdmission = {
    admission: admission.answers.admission,
    observationWait: [...(admission.answers.observationWait as readonly string[])].sort(),
    mayStart: admission.answers.mayStart,
  }
  const codeAdmission = {
    admission: 'A' + start.admission,
    observationWait: start.observation.map(ref).sort(),
    mayStart: start.mayStart === 'Ready',
  }
  for (const field of ['admission', 'observationWait', 'mayStart'] as const)
    if (canon(modelAdmission[field]) !== canon(codeAdmission[field]))
      return `Derivation differs after ${check}/success state ${index} (${step.action}) ${shown.for}: ` +
        `admission.${field} model ${JSON.stringify(modelAdmission[field])} code ${JSON.stringify(codeAdmission[field])} ` +
        `(post-fold admission) facts ${admissionKey}`
  return null
}

// The FV gap: the witness state is not only decoded from facts; every move its own due-step
// list shows is actually run through the engine and must be accepted. A task move is folded
// back and the four answers are re-derived at the resulting state; a contract/fix step runs
// the real proposal move. This is what makes a shown-but-impossible step fail.
for (const check of checks)
  test(`${check} every shown move is accepted and folds`, async () => {
    const failures = await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const project = (yield* toWorking(journal)).state
      const build = fixtureFor(project)
      const trace = traceOf(check, 'success')
      expect(trace.modelRevision).toBe(modelRevision(check))
      const owesTrace = traceOf('derivationOwes', 'success')
      const admissionTrace = traceOf('derivationAdmission', 'success')
      expect(owesTrace.modelRevision).toBe(modelRevision('derivationOwes'))
      expect(admissionTrace.modelRevision).toBe(modelRevision('derivationAdmission'))
      const owesOracle = owesTrace.states.map((row) => ({
        facts: decodeFacts(record(row.state.facts!)), answers: record(row.state.answers!),
      }))
      const admissionOracle = admissionTrace.states.map((row) => ({
        facts: decodeFacts(record(row.state.facts!)), answers: record(row.state.answers!),
      }))
      const found: string[] = []
      for (const [index, step] of trace.states.entries()) {
        const facts = decodeFacts(record(step.state.facts!))
        const answers = record(step.state.answers!)
        const { project: state, task } = build(facts)
        // The model's own observe answer decides whether the report must carry a finding.
        const observed = check === 'derivationUnsettled'
          ? answers.observe !== 'NoAttempt' : attemptToObserve(state, task) !== undefined
        for (const shown of shownSteps(state, task)) {
          const driven = drive(state, task, shown, observed)
          if (Result.isFailure(driven.result)) {
            found.push(`${check} state ${index} (${step.action}) ${shown.for}: ` +
              `${driven.result.failure.code} ${driven.result.failure.why}`)
            continue
          }
          if ('work' in driven.result.success) {
            const folded = foldTask(state, driven.result.success)
            try {
              expectConsistent(folded)
            } catch (error) {
              found.push(`${check} state ${index} (${step.action}) ${shown.for} folded: ${String(error)}`)
            }
            const post = postFoldMismatch(check, step, index, facts, folded, driven.result.success,
              shown, owesOracle, admissionOracle)
            if (post !== null) found.push(post)
          }
        }
      }
      return found
    }))))
    expect(failures).toEqual([])
  })

// The code-side mutations: change one answer at the first state where it is non-default and
// prove the comparator names it. This is the literal proof a changed code answer is caught.
const codeMutations: ReadonlyArray<readonly [Check, Mutation, string]> = [
  ['derivationUnsettled', 'unsettledNone', 'unsettled.own'],
  ['derivationOwes', 'owesNone', 'owes.owed'],
  ['derivationAdmission', 'admissionReady', 'admission.admission'],
  ['derivationWait', 'waitReady', 'wait.reason'],
]
const firstCaught = (check: Check, mutation: Mutation, question: string) =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* toWorking(journal)).state
    const build = fixtureFor(project)
    const trace = traceOf(check, 'success')
    expect(trace.modelRevision).toBe(modelRevision(check))
    for (const [index, step] of trace.states.entries()) {
      const facts = decodeFacts(record(step.state.facts!))
      const answers = record(step.state.answers!)
      const { project: state, task } = build(facts)
      const mismatch = firstMismatch(check, 'success', step, index, facts, answers, state, task, mutation)
      if (mismatch === null || !mismatch.includes(question)) continue
      return mismatch
    }
    return null
  }))))
for (const [check, mutation, question] of codeMutations)
  test(`a changed code answer is caught: ${question}`, async () => {
    const caught = await firstCaught(check, mutation, question)
    expect(caught).not.toBeNull()
    expect(caught!).toContain(question)
  })

// A drift that changes only one code path, not the whole answer. Each mutation is a plausible
// partial edit: the other paths, the other phases and the other questions stay correct.
const splitMutations: ReadonlyArray<readonly [Check, Mutation, string]> = [
  ['derivationUnsettled', 'observeWorkFound', 'unsettled.observe'],
  ['derivationUnsettled', 'dropReplacedRaw', 'unsettled.drop'],
  ['derivationUnsettled', 'dropStartedPhases', 'unsettled.dropRequiresFinding'],
  ['derivationOwes', 'ownerPendingFix', 'owes.possible'],
  ['derivationAdmission', 'observationReplaced', 'admission.observationWait'],
  ['derivationWait', 'waitCapacityFirst', 'wait.reason'],
]
for (const [check, mutation, question] of splitMutations)
  test(`a single-path drift is caught: ${mutation}`, async () => {
    const caught = await firstCaught(check, mutation, question)
    expect(caught).not.toBeNull()
    expect(caught!).toContain(question)
  })

// The model defines each shared answer once: every check that carries one imports
// `derivation` and does not define its own settlement/admission/observation/wait rule.
const sharedChecks = [
  ...checks,
  'partOrder', 'contractAdmission', 'settledDrop', 'settledSent',
  'unsettledAttempt', 'restartUnsettled', 'unsettledFinding',
] as const

test('every check that carries a shared task answer imports the one definition', () => {
  const source = readFileSync(join(root, 'core/model/lines.qnt'), 'utf8')
  for (const name of ['ownUnsettled', 'observe', 'drop', 'admission', 'wait(', 'defaultOwed', 'possible', 'parties'])
    expect(source).toContain('pure def ' + name)
  for (const check of sharedChecks) {
    const file = readFileSync(modelFile(check), 'utf8')
    expect(file).toContain('import derivation(')
    for (const local of [
      'pure def admission', 'pure def settled(', 'pure def wait(', 'pure def ownUnsettled',
      'pure def observe(', 'pure def drop(', 'pure def defaultOwed', 'pure def possible(',
      'pure def parties(',
    ]) expect(file).not.toContain(local)
  }
  // The rewritten checks consume the shared answers, not a private copy.
  expect(readFileSync(modelFile('partOrder'), 'utf8')).toContain('admission(facts)')
  expect(readFileSync(modelFile('contractAdmission'), 'utf8')).toContain('admission(facts)')
  expect(readFileSync(modelFile('settledDrop'), 'utf8')).toContain('ownUnsettled(')
  expect(readFileSync(modelFile('settledSent'), 'utf8')).toContain('settlesRetained = carriesRetained')
  expect(readFileSync(modelFile('unsettledAttempt'), 'utf8')).toContain('observe(facts)')
  expect(readFileSync(modelFile('restartUnsettled'), 'utf8')).toContain('ownUnsettled(facts)')
  expect(readFileSync(modelFile('unsettledFinding'), 'utf8')).toContain('ownUnsettled(facts)')
})

// The registry audit: every row is in exactly one class, a derivation row imports the shared
// module, and every high-risk row's file actually calls the consistency comparator. A row
// cannot be silently classified as high-risk without the call.
// A comparator call counts only when it is executed code: comments and string/template
// literals are blanked first, then the loop bodies are brace-matched. A call moved outside
// the loop, commented out, or left after a throw does not satisfy the audit. A high-risk
// file with no loop that really runs the comparator fails: two calls anywhere are not a
// witness loop.
const codeOnly = (source: string): string => {
  let out = ''
  let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code'
  const blank = (char: string) => char === '\n' ? '\n' : ' '
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!
    const next = source[index + 1]
    if (state === 'line') {
      out += blank(char)
      if (char === '\n') state = 'code'
      continue
    }
    if (state === 'block') {
      out += blank(char)
      if (char === '*' && next === '/') { out += blank(next!); index += 1; state = 'code' }
      continue
    }
    if (state === 'single' || state === 'double') {
      out += blank(char)
      if (char === '\\') { out += blank(next!); index += 1 }
      else if ((state === 'single' && char === "'") || (state === 'double' && char === '"'))
        state = 'code'
      continue
    }
    if (state === 'template') {
      out += blank(char)
      if (char === '\\') { out += blank(next!); index += 1 }
      else if (char === '`') state = 'code'
      continue
    }
    if (char === '/' && next === '/') { out += blank(char); state = 'line'; continue }
    if (char === '/' && next === '*') { out += blank(char); state = 'block'; continue }
    if (char === "'") { out += blank(char); state = 'single'; continue }
    if (char === '"') { out += blank(char); state = 'double'; continue }
    if (char === '`') { out += blank(char); state = 'template'; continue }
    out += char
  }
  return out
}

const loopBodies = (
  code: string, pattern: RegExp,
): ReadonlyArray<{ readonly indent: number; readonly body: string }> => {
  const loops: { indent: number; body: string }[] = []
  for (const match of code.matchAll(pattern)) {
    const open = code.indexOf('{', match.index! + match[0].length - 1)
    let index = open + 1
    let depth = 1
    for (; index < code.length && depth > 0; index += 1) {
      if (code[index] === '{') depth += 1
      else if (code[index] === '}') depth -= 1
    }
    loops.push({ indent: match[1]!.length, body: code.slice(open + 1, index - 1) })
  }
  return loops
}

// The trace loop is the witness loop when a file has one: every trace step is the mapped
// state. Only a file without a trace loop may use another loop that really runs the
// comparator. Either way the call must be live code inside the body, and no loop without it
// can make a high-risk file pass.
const witnessLoops = (
  source: string, call: string,
): ReadonlyArray<{ readonly indent: number; readonly body: string }> => {
  const code = codeOnly(source)
  const traces = loopBodies(code, /^(\s*)for \(const step of trace\.states\.slice\(1\)\) \{/gmu)
  if (traces.length > 0) return traces
  return loopBodies(code, /^(\s*)for \((?:const|let) \w+ of [^\n]+\) \{/gmu)
    .filter(({ body }) => body.includes(call))
}

const highRisk: Readonly<Record<string, string>> = {
  staffCapacity: 'staff-capacity-regression.test.ts',
  splitDependency: 'split-dependency.test.ts',
  partOrder: 'part-order.test.ts',
  collectResults: 'parent-review.test.ts',
  feedbackChain: 'parent-review.test.ts',
  parentReturns: 'parent-review.test.ts',
  requiredFollowing: 'required-following.test.ts',
  parentFinish: 'parent-review.test.ts',
  parentDrop: 'parent-drop.test.ts',
  dropPickup: 'drop-pickup.test.ts',
  dropRequest: 'drop-request.test.ts',
  dropPause: 'drop-pause.test.ts',
  hostFifoOrder: 'host-fifo.test.ts',
  hostFifoGrouping: 'host-fifo.test.ts',
  hostFifoReport: 'host-fifo.test.ts',
  hostFifoAttribution: 'host-fifo.test.ts',
  hostFifoQueueOrder: 'host-fifo.test.ts',
  hostFifoSlotRelease: 'host-fifo.test.ts',
  serialReuse: 'serial-reuse.test.ts',
  serialReuseFacts: 'serial-reuse.test.ts',
  contractAdmission: 'contract-admission.test.ts',
  unsettledAttempt: 'unsettled-attempt.test.ts',
  restartUnsettled: 'op-5-replay-unsettled.test.ts',
  relayedAct: 'op-5-relay-drop.test.ts',
  relayedAsk: 'op-5-relay-drop.test.ts',
}

test('every registered check says which derivation it witnesses or why it has none', () => {
  const rows = registeredChecks(root)
  const shared = new Set<string>(sharedChecks)
  // Every high-risk row names a replay that really calls the comparator. A trace loop must
  // call it inside the loop body (the mapped state), not merely somewhere in the file, and
  // before any top-level throw that ends the iteration. This is a brace match, not a line
  // window, so moving the call just outside the loop fails.
  const loopCall: Readonly<Record<string, string>> = {
    'host-fifo.test.ts': 'expectConsistent(current)',
    'op-5-replay-unsettled.test.ts': 'expectConsistent(project)',
  }
  for (const [row, file] of Object.entries(highRisk)) {
    expect(rows).toContain(row)
    const source = readFileSync(join(import.meta.dir, file), 'utf8')
    const call = loopCall[file] ?? 'expectConsistent('
    const loops = witnessLoops(source, call)
    // No executed comparator inside any loop: the row cannot be high-risk.
    expect(loops.length).toBeGreaterThan(0)
    for (const loop of loops) {
      expect(loop.body).toContain(call)
      const lines = loop.body.split('\n')
      const inner = loop.indent + 2
      for (const [index, line] of lines.entries()) {
        if (!/^\s*throw\b/u.test(line)) continue
        const indent = (line.match(/^\s*/u)?.[0] ?? '').length
        if (indent !== inner) continue
        // An unconditional top-level throw ends the iteration; the comparator must run first
        // (the nearest statement before it), and nothing after it can be reached.
        const before = lines.slice(0, index).join('\n')
        expect(before).toContain(call)
        const previous = [...lines.slice(0, index)].reverse().find((line) => line.trim() !== '') ?? ''
        expect(previous).toContain(call)
        expect(lines.slice(index + 1).join('\n')).not.toContain(call)
      }
    }
  }
  const table = rows.map((row) => {
    if ((checks as readonly string[]).includes(row)) return `${row}\tderivation witness`
    if (shared.has(row)) return `${row}\tshared derivation check; its replay may also be high-risk`
    if (row in highRisk) return `${row}\thigh-risk transition replay calls expectConsistent`
    return `${row}\tmove/effect witness: local guards are mechanism; the shared answers are compared by the derivation checks`
  })
  console.log(table.join('\n'))
  expect(table.length).toBe(rows.length)
  expect(new Set(rows).size).toBe(rows.length)
  // The classes are exhaustive and disjoint, and the count is the registry's own count.
  const derivationRows = rows.filter((row) => (checks as readonly string[]).includes(row))
  const sharedRows = rows.filter((row) => shared.has(row) && !(checks as readonly string[]).includes(row))
  const highRiskOnly = rows.filter((row) => row in highRisk && !shared.has(row))
  const moveRows = rows.filter((row) => !shared.has(row) && !(row in highRisk))
  expect(derivationRows.length).toBe(4)
  expect(sharedRows.length).toBe(7)
  const sharedHighRisk = Object.keys(highRisk).filter((row) => shared.has(row)).length
  expect(highRiskOnly.length).toBe(Object.keys(highRisk).length - sharedHighRisk)
  expect(derivationRows.length + sharedRows.length + highRiskOnly.length + moveRows.length).toBe(rows.length)
  expect(rows.length).toBe(85)
})
