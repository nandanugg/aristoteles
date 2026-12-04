// Brief 10 S3: the model defines each shared task answer once (`core/model/lines.qnt`,
// `derivation`); every state of every derivation witness is replayed against every code
// derivation for that answer. A mismatch names the check/kind, state, action, question,
// model answer, code answer, code derivation and the state's case facts. The four model
// mutants and the four code-side mutations prove the comparison catches a changed answer.
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Effect } from 'effect'
import { open, withJournal } from '../../../../src/store/project.probe.ts'
import { toWorking } from '../../../../src/store/task.probe.ts'
import {
  observationWaits, taskAdmission, taskDutyOf, taskMembership, unsettledAttempt, attemptToObserve, attemptToDrop,
  dropRequiresFinding, ownerWaits, waitReasonWords,
} from './imports.probe.ts'
import { taskDropDisposition } from '../../../schema/project.ts'
import { waitReason } from '../waits.ts'
import { readTrace, record, registeredChecks } from './driver.ts'
import { decodeFacts, fixtureFor, BLOCKER, PARENT, SUBJECT, type Facts } from './derivation-fixture.ts'
import { codeParties, codePossible } from './derivation.probe.ts'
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
    case 'Unsettled': return { tag: 'WUnsettled', value: Number(value.attempt) }
  }
}
const waitReasonOf = (project: Parameters<typeof taskDutyOf>[0], task: Parameters<typeof taskDutyOf>[1]) =>
  waitReason(project, task)

export type CodeAnswers = Readonly<Record<string, unknown>>
export type Mutation = 'None' | 'unsettledNone' | 'owesNone' | 'admissionReady' | 'waitReady'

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
    return answer
  }
  if (check === 'derivationOwes') {
    const answer = {
      owed: party(taskDutyOf(project, task)),
      parties: codeParties(project, task).map(party).sort(),
      possible: codePossible(project, task).map(party).sort(),
    }
    if (mutation === 'owesNone') return { ...answer, owed: 'PartyNone' }
    return answer
  }
  if (check === 'derivationAdmission') {
    const value = taskAdmission(project, task)
    const explicit = taskAdmission(project, task, project.read)
    if (value !== explicit) throw new Error('taskAdmission differs from its explicit read')
    const observation = observationWaits(project, task).map(ref).sort()
    const answer = {
      admission: admission(value), observationWait: observation,
      mayStart: value === 'Ready' && observation.length === 0,
    }
    if (mutation === 'admissionReady') return { ...answer, admission: 'AReady' }
    return answer
  }
  const answer = { reason: wait(waitReasonOf(project, task)) }
  if (mutation === 'waitReady') return { reason: 'WReady' }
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
): Secondary | null => {
  if (check === 'derivationUnsettled') {
    const phase = task.phase._tag
    if (phase === 'Dropped') {
      const expected = answers.own === 'NoAttempt'
        ? { _tag: 'Ready' as const }
        : { _tag: 'Unsettled' as const, task: task.key, attempt: (answers.own as { value: number }).value }
      const actual = waitReasonOf(project, task)
      if (canon(expected) !== canon(actual)) return ['unsettled.dropWait', expected, actual, 'waitReason Dropped branch']
      if (dropRequiresFinding(project, task) !== (answers.own !== 'NoAttempt'))
        return ['unsettled.dropRequiresFinding', answers.own !== 'NoAttempt', dropRequiresFinding(project, task), 'dropRequiresFinding Dropped branch']
    }
    if (membership === 'CurrentMember' &&
        (phase === 'Sent' || phase === 'Raised' || phase === 'Split')) {
      const expected = answers.drop !== 'NoAttempt'
      const actual = dropRequiresFinding(project, task)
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
      `(${derivations[check]![question]}) facts ${JSON.stringify(facts)}`
  }
  const derived = secondary(check, facts.membership, answers, project, task)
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

// The code-side mutations: change one answer at the first state where it is non-default and
// prove the comparator names it. This is the literal proof a changed code answer is caught.
const codeMutations: ReadonlyArray<readonly [Check, Mutation, string]> = [
  ['derivationUnsettled', 'unsettledNone', 'unsettled.own'],
  ['derivationOwes', 'owesNone', 'owes.owed'],
  ['derivationAdmission', 'admissionReady', 'admission.admission'],
  ['derivationWait', 'waitReady', 'wait.reason'],
]
for (const [check, mutation, question] of codeMutations)
  test(`a changed code answer is caught: ${question}`, async () => {
    const caught = await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const project = (yield* toWorking(journal)).state
      const build = fixtureFor(project)
      const trace = traceOf(check, 'success')
      expect(trace.modelRevision).toBe(modelRevision(check))
      for (const [index, step] of trace.states.entries()) {
        const facts = decodeFacts(record(step.state.facts!))
        const answers = record(step.state.answers!)
        const { project: state, task } = build(facts)
        const plain = codeAnswer(check, state, task)
        const field = question.split('.').at(-1)!
        const value = plain[field]
        const isDefault = field === 'own' ? canon(value) === canon('NoAttempt')
          : field === 'owed' ? canon(value) === canon('PartyNone')
            : field === 'admission' ? canon(value) === canon('AReady')
              : canon(value) === canon('WReady')
        if (isDefault) continue
        const mismatch = firstMismatch(check, 'success', step, index, facts, answers, state, task, mutation)
        expect(mismatch).not.toBeNull()
        expect(mismatch!).toContain(question)
        return true
      }
      return false
    }))))
    expect(caught).toBe(true)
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
// Brace-match each trace loop, ignoring braces inside strings, templates and comments. A line
// window is not enough: a call moved just past the closing brace would still be near.
const traceLoops = (source: string): ReadonlyArray<{ readonly indent: number; readonly body: string }> => {
  const loops: { indent: number; body: string }[] = []
  const pattern = /^(\s*)for \(const step of trace\.states\.slice\(1\)\) \{/gmu
  for (const match of source.matchAll(pattern)) {
    const open = source.indexOf('{', match.index! + match[0].length - 1)
    let index = open + 1
    let depth = 1
    let state: 'code' | 'single' | 'double' | 'template' | 'line' | 'block' = 'code'
    for (; index < source.length && depth > 0; index += 1) {
      const char = source[index]!
      const next = source[index + 1]
      if (state === 'line') {
        if (char === '\n') state = 'code'
        continue
      }
      if (state === 'block') {
        if (char === '*' && next === '/') { state = 'code'; index += 1 }
        continue
      }
      if (state === 'single' || state === 'double') {
        if (char === '\\') index += 1
        else if ((state === 'single' && char === "'") || (state === 'double' && char === '"'))
          state = 'code'
        continue
      }
      if (state === 'template') {
        if (char === '\\') index += 1
        else if (char === '`') state = 'code'
        continue
      }
      if (char === '/' && next === '/') { state = 'line'; index += 1; continue }
      if (char === '/' && next === '*') { state = 'block'; index += 1; continue }
      if (char === "'") { state = 'single'; continue }
      if (char === '"') { state = 'double'; continue }
      if (char === '`') { state = 'template'; continue }
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) break
      }
    }
    loops.push({ indent: match[1]!.length, body: source.slice(open + 1, index) })
  }
  return loops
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
  holdWhileWaiting: 'nothing-stuck.test.ts',
  holdCrashRelease: 'nothing-stuck.test.ts',
  noDeadEnds: 'nothing-stuck.test.ts',
  stuckShown: 'nothing-stuck.test.ts',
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
    expect(source).toContain('expectConsistent')
    const loops = traceLoops(source)
    if (loops.length === 0) {
      expect((source.match(/expectConsistent\(/gu) ?? []).length).toBeGreaterThanOrEqual(2)
      continue
    }
    for (const loop of loops) {
      expect(loop.body).toContain(loopCall[file] ?? 'expectConsistent(')
      const callAt = loop.body.indexOf(loopCall[file] ?? 'expectConsistent(')
      const lines = loop.body.split('\n')
      const inner = loop.indent + 2
      for (const [index, line] of lines.entries()) {
        if (!/^\s*throw\b/u.test(line)) continue
        const indent = (line.match(/^\s*/u)?.[0] ?? '').length
        if (indent !== inner) continue
        // An unconditional top-level throw ends the iteration; the comparator must run first
        // (the nearest statement before it), and nothing after it can be reached.
        const before = lines.slice(0, index).join('\n')
        expect(before).toContain(loopCall[file] ?? 'expectConsistent(')
        const previous = [...lines.slice(0, index)].reverse().find((line) => line.trim() !== '') ?? ''
        expect(previous).toContain(loopCall[file] ?? 'expectConsistent(')
        expect(lines.slice(index + 1).join('\n')).not.toContain(loopCall[file] ?? 'expectConsistent(')
        expect(callAt).toBeGreaterThanOrEqual(0)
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
  expect(rows.length).toBe(78)
})
