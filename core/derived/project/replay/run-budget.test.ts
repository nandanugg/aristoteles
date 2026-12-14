// The runBudget witness: a run's budget has two dimensions, each Unlimited or a positive
// Limited limit. Only the run holding a session's task is charged by its report, and a
// report held by two runs splits its growth exactly; a spent run raises Budget by itself in
// the same transaction (a Working run asks its session to stop first); the owner extends a
// limited dimension (an Unlimited dimension is refused) or takes the collected result as is;
// wall time crossing while parts are Sent raises the root instead of stalling. The mutant
// drops the guard that refuses a start on a spent run, so the engine's refusal proves it.
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Clock, Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, staffInput, startFixtureSession, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../../../actions/task.ts'
import {
  Availability, Budget, BudgetMinutes, ConcurrencyLimit, Direction, Label, TaskKey, TokenCount, addBudgetLimit, budgetSpent,
  type Requested,
  type Of, type Project,
} from '../../../schema/project.ts'
import { runOpenedAt, runSpentTokens } from '../../../state/history.ts'
import { foldWithHistory } from '../../../state/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'runBudget'
const kinds = ['success', 'fault', 'mutant'] as const

type ModelState = {
  readonly aLimit: number
  readonly last: string
  readonly aMinutesUnlimited: boolean
  readonly aSpent: number
  readonly aPhase: 'AWork' | 'ARequested' | 'ARaised' | 'AExtended' | 'ATaken'
  readonly aAdded: boolean
  readonly aStopped: boolean
  readonly held: number
  readonly partA: boolean
  readonly reported: number
  readonly bHeld: boolean
  readonly splitReported: number
  readonly shareA: number
  readonly shareB: number
  readonly minutesCrossed: boolean
  readonly minutesObserved: boolean
  readonly refusals: readonly number[]
  readonly overBudgetStart: boolean
}
const model = (step: { readonly state: unknown }): ModelState => step.state as ModelState

const runDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Meter the run', summary: { lead: 'Work the items under one budget.', points: ['Each item is reported with its evidence.'] },
  brief: 'Work each item the run names.',
  standards: [],
  labels: ['mode', 'Item'],
  ...stagesAndRelations(direction, [
    { name: 'Change set', role: direction.stages[0]!.role, brief: 'Name each item once.' },
    { name: 'Work', role: direction.stages[0]!.role, brief: 'Do the item.' },
  ]),
})
const modeLabel = Schema.decodeUnknownSync(Label)({ name: 'mode', value: 'Fast' })
const itemLabel = (item: string) => Schema.decodeUnknownSync(Label)({ name: 'Item', value: item })
const part = (task: Of<typeof TaskKey>, item: string) => ({
  task, name: 'Item ' + item, summary: { lead: 'Do ' + item + '.', points: ['Do ' + item + '.'] }, brief: 'Do ' + item + '.', stage: 'Work',
  reviewer: 'role:pipeline',
  labels: [itemLabel(item)], artifact: { _tag: 'None' as const },
  order: { _tag: 'Independent' as const }, why: 'One item.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'The run works the items.', reviewFit: 'One review reads them.', parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

// A Budget stop's confirmation raises the task with the stopped attempt and the result the
// request carried, so the raise keeps the dead attempt's operations and its feedback.
const expectBudgetConfirmed = (
  stopped: Project,
  work: Extract<Of<typeof Requested>['work'], { _tag: 'Attempt' }>,
  reason: Extract<Of<typeof Requested>['reason'], { _tag: 'Budget' }>,
): void => {
  expect(stopped.tasks.get(runKey)?.phase).toMatchObject({
    _tag: 'Raised',
    attempt: { _tag: 'Attempted', number: work.attempt, operations: work.operations },
    retained: reason.previous._tag === 'Present'
      ? { _tag: 'Retained', result: reason.previous.result, outcomes: [], feedback: reason.feedback }
      : { _tag: 'NoResult' },
  })
}

const runKey = TaskKey.make('task:run-budget')
const itemA = TaskKey.make('task:item-a')
const secondKey = TaskKey.make('task:second-run')
const itemS = TaskKey.make('task:second-s')
const itemT = TaskKey.make('task:second-t')

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, runDirection))).state
  return (yield* startFixtureSession(journal, started)).state
})

const budgetFact = (tokens: number, minutes?: number) => ({
  tokens: tokens === 0 ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: TokenCount.make(tokens) },
  minutes: minutes === undefined ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: BudgetMinutes.make(minutes) },
})

const runOf = (budget: Budget) => ({
  _tag: 'Run' as const, basis: { _tag: 'None' as const }, budget, concurrency: ConcurrencyLimit.make(2),
})
const openLeafRun = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, run: ReturnType<typeof runOf> | { readonly _tag: 'None' },
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return yield* Effect.result(sendTask(journal, draftKey, project.read,
    { ...draft, name: 'Metered leaf run', summary: { lead: 'Work the leaf under a budget.', points: ['Work the leaf under a budget.'] }, brief: 'Work the leaf under a budget.',
      labels: [modeLabel], artifact: { _tag: 'None' }, run } as never).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: liveSession(project) }) })))
})

const openKeyedRun = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, run: ReturnType<typeof runOf>,
  parts: readonly ReturnType<typeof part>[],
) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return yield* Effect.result(ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, name: 'Metered run', summary: { lead: 'Work the items under a budget.', points: ['Work the items under a budget.'] }, brief: 'Work the items under a budget.',
      labels: [modeLabel], artifact: { _tag: 'None' }, run, partition: plan(...parts) },
  }))
})

const pickup = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.result(staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} }))

// Finish a working item for good: report its result, record its commands, open its review
// and accept it. The part is Done afterwards.
const finishWorking = (journal: Journal, project: Project, key: Of<typeof TaskKey>, item: string) =>
  Effect.gen(function* () {
    const phase = project.tasks.get(key)?.phase
    if (phase?._tag !== 'Working') throw new Error('Expected the item to run')
    const reported = (yield* staffInput(journal, {
      ...line(key), read: project.read, move: 'next',
      input: {
        attempt: Number(phase.attempt.number), answer: 'Finished ' + item,
        files: [{ path: 'output-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
      },
    })).state
    const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
    const session = [...ready.sessions.values()].find((held) => held._tag === 'Live')
    if (!session || session._tag !== 'Live') throw new Error('No live session for the review')
    const reviewed = (yield* startChild(journal, ready, key, session, 'Review')).state
    return (yield* submit(journal, {
      ...line(key), read: reviewed.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewed, line(key), session)) }))).state
  })

const liveSession = (project: Project) => {
  const session = [...project.sessions.values()].find((held) => held._tag === 'Live')
  if (!session || session._tag !== 'Live') throw new Error('No live session')
  return session
}

// One measured report through the real session observation, then a resume. The engine
// raises Budget on the run in the same transaction when the report crosses it.
const reportTotal = (journal: Journal, project: Project, tokens: number) => Effect.gen(function* () {
  const session = liveSession(project)
  const reported = (yield* observeSession(journal, project, session.key, 'Paused',
    { _tag: 'Reported', tokens: TokenCount.make(tokens) })).state
  const resumed = (yield* observeSession(journal, reported, session.key, 'Live')).state
  return resumed
})

const addBudget = (
  journal: Journal, project: Project, who: 'owner' | 'staff', tokens: number, minutes: number,
  key: Of<typeof TaskKey> = runKey,
) => {
  const request = {
    read: project.read, line: 'Task', key, move: 'addBudget',
    input: { value: {
      tokens: tokens === 0 ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: TokenCount.make(tokens) },
      minutes: minutes === 0 ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: BudgetMinutes.make(minutes) },
    } },
  } as const
  return who === 'owner' ? Effect.result(ownerInput(journal, request)) : Effect.result(staffInput(journal, request))
}

const takeAsIs = (journal: Journal, project: Project, key: Of<typeof TaskKey> = runKey) => Effect.result(ownerInput(journal, {
  read: project.read, line: 'Task', key, move: 'takeAsIs', input: { why: 'Take the collected parts.' },
}))

const raisedKey = (project: Project) => project.tasks.get(runKey)?.phase._tag === 'Raised' ? runKey : secondKey

const evidence = {
  source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file: 'output-A', lines: { first: 1, last: 1 }, text: 'A' },
}

// A clock the witness can move: wall time is the one input the trace cannot take from a
// real journal step, so the cross-minutes action advances it.
let clockOffset = 0
const clockNow = () => Date.now() + clockOffset
const clock: Clock.Clock = {
  currentTimeMillisUnsafe: clockNow,
  currentTimeMillis: Effect.sync(clockNow),
  monotonicTimeNanosUnsafe: () => BigInt(clockNow()) * 1_000_000n,
  monotonicTimeNanos: Effect.sync(() => BigInt(clockNow()) * 1_000_000n),
  currentTimeNanosUnsafe: () => BigInt(clockNow()) * 1_000_000n,
  currentTimeNanos: Effect.sync(() => BigInt(clockNow()) * 1_000_000n),
  sleep: () => Effect.void,
}

// Drive one model action against the real engine.
const drive = (journal: Journal, project: Project, previous: ModelState, step: {
  readonly action: string; readonly picks: Readonly<Record<string, unknown>>; readonly state: unknown
}) => Effect.gen(function* () {
  const next = model(step)
  if (JSON.stringify(next) === JSON.stringify(previous)) return
  switch (next.last) {
    case 'Init': return
    case 'ReportNobody': {
      yield* reportTotal(journal, project, Number(next.reported))
      const view = yield* readOpenProject(journal)
      expect(view.tasks.get(runKey)?.phase._tag).not.toBe('Raised')
      if (!next.minutesCrossed)
        expect([...view.tasks.values()].some((task) => task.phase._tag === 'Raised')).toBe(false)
      return
    }
    case 'StartA': {
      const picked = yield* pickup(journal, project, runKey)
      expect(Result.isSuccess(picked)).toBe(true)
      return
    }
    case 'StartB': {
      const picked = yield* pickup(journal, project, itemS)
      expect(Result.isSuccess(picked)).toBe(true)
      return
    }
    case 'ReportHeld': {
      yield* reportTotal(journal, project, Number(next.reported))
      const root = (yield* readOpenProject(journal)).tasks.get(runKey)
      if (next.aPhase === 'ARequested' && previous.aPhase === 'AWork') {
        expect(root?.phase._tag).toBe('Requested')
        if (root?.phase._tag === 'Requested') expect(root.phase.reason._tag).toBe('Budget')
      }
      return
    }
    case 'ReportSplit': {
      yield* reportTotal(journal, project, Number(next.reported))
      const events = yield* journal.eventsAfter(0 as never)
      const folded = foldWithHistory(events, null, journalGuidance(journal).snapshot())
      if (folded._tag === 'Failure') throw new Error('The journal did not fold')
      expect(runSpentTokens(folded.success.history, runKey)).toEqual(TokenCount.make(Number(next.shareA)))
      expect(runSpentTokens(folded.success.history, secondKey)).toEqual(TokenCount.make(Number(next.shareB)))
      return
    }
    case 'FinishA': {
      const phase = project.tasks.get(runKey)?.phase
      if (phase?._tag === 'Working') {
        yield* finishWorking(journal, project, runKey, 'A')
      } else if (phase?._tag === 'Requested' && phase.reason._tag === 'Budget' && phase.work._tag === 'Attempt') {
        const stopped = (yield* submit(journal, {
          read: project.read, line: 'Task', key: runKey, move: 'stopped',
          input: { _tag: 'Work', attempt: phase.work.attempt, found: { _tag: 'Finished', evidence: [evidence] } },
        }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff' as const, session: liveSession(project) }) }))).state
        expectBudgetConfirmed(stopped, phase.work, phase.reason)
      }
      return
    }
    case 'FinishB': {
      yield* finishWorking(journal, project, itemS, 'S')
      return
    }
    case 'StopWorking': {
      const root = project.tasks.get(runKey)
      if (root?.phase._tag !== 'Requested' || root.phase.reason._tag !== 'Budget' || root.phase.work._tag !== 'Attempt')
        throw new Error('Expected the run to ask its session to stop')
      const work = root.phase.work
      const stopped = (yield* submit(journal, {
        read: project.read, line: 'Task', key: runKey, move: 'stopped',
        input: { _tag: 'Work', attempt: work.attempt, found: { _tag: 'Finished', evidence: [evidence] } },
      }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff' as const, session: liveSession(project) }) }))).state
      expectBudgetConfirmed(stopped, work, root.phase.reason)
      return
    }
    case 'AddBudget': {
      const refused = yield* addBudget(journal, yield* readOpenProject(journal), 'owner', Number(next.aLimit) - Number(previous.aLimit), 0)
      expect(Result.isSuccess(refused)).toBe(true)
      const task = (yield* readOpenProject(journal)).tasks.get(runKey)
      const budget = task?.run._tag === 'Run' ? task.run.budget : undefined
      expect(budget?.minutes._tag).toBe('Unlimited')
      return
    }
    case 'RefusedUnlimited': {
      const view = yield* readOpenProject(journal)
      const key = raisedKey(view)
      const refused = yield* addBudget(journal, view, 'owner', key === runKey ? 0 : 5, key === runKey ? 5 : 0, key)
      expect(Result.isFailure(refused)).toBe(true)
      if (Result.isFailure(refused)) expect(refused.failure.code).toBe('InvalidInput')
      return
    }
    case 'RefusedStaff': {
      const view = yield* readOpenProject(journal)
      const refused = yield* addBudget(journal, view, 'staff', 5, 0, raisedKey(view))
      expect(Result.isFailure(refused)).toBe(true)
      if (Result.isFailure(refused)) expect(refused.failure.code).toBe('WrongActor')
      return
    }
    case 'RefusedZero': {
      const view = yield* readOpenProject(journal)
      const refused = yield* addBudget(journal, view, 'owner', 0, 0, raisedKey(view))
      expect(Result.isFailure(refused)).toBe(true)
      if (Result.isFailure(refused)) expect(refused.failure.code).toBe('InvalidInput')
      return
    }
    case 'RefusedOpenZero': {
      const view = yield* readOpenProject(journal)
      const { key: draftKey, ...draft } = draftFor(view, TaskKey.make('task:zero-run'))
      const refused = yield* Effect.result(ownerInput(journal, {
        line: 'Task', key: draftKey, read: view.read, move: 'open',
        input: { _tag: 'Partition', ...draft, name: 'Zero run', summary: { lead: 'Refuse a zero limit.', points: ['Refuse a zero limit.'] }, brief: 'Refuse a zero limit.',
          labels: [modeLabel], artifact: { _tag: 'None' },
          run: runOf({ tokens: { _tag: 'Limited', max: 0 as Of<typeof TokenCount> }, minutes: { _tag: 'Unlimited' } }),
          partition: plan(part(TaskKey.make('task:zero-a'), 'Z')) },
      }))
      expect(Result.isFailure(refused)).toBe(true)
      if (Result.isFailure(refused)) expect(refused.failure.code).toBe('InvalidInput')
      return
    }
    case 'RefusedTakeAsIs': {
      const view = yield* readOpenProject(journal)
      const refused = yield* takeAsIs(journal, view, raisedKey(view))
      expect(Result.isFailure(refused)).toBe(true)
      return
    }
    case 'TakeAsIs': {
      const taken = yield* takeAsIs(journal, yield* readOpenProject(journal))
      expect(Result.isSuccess(taken)).toBe(true)
      expect((yield* readOpenProject(journal)).tasks.get(runKey)?.phase._tag).toBe('Done')
      return
    }
    case 'CrossMinutes': {
      // Wall time crosses the minute limit of the second run while its parts are Sent.
      clockOffset += 10 * 60_000
      return
    }
    case 'RaiseMinutes': {
      // E3: drive the new non-refused-pickup path — another run opening raises the spent
      // minutes run automatically in the same transaction.
      const view = yield* readOpenProject(journal)
      const other = yield* openLeafRun(journal, view, TaskKey.make('task:trigger-minutes'), { _tag: 'None' })
      expect(Result.isSuccess(other)).toBe(true)
      const root = (yield* readOpenProject(journal)).tasks.get(secondKey)
      expect(root?.phase._tag).toBe('Raised')
      if (root?.phase._tag === 'Raised') expect(root.phase.cause._tag).toBe('Budget')
      return
    }
    case 'RefusedStart':
    case 'OverBudgetStart': {
      // A start on a spent run: the engine refuses it (the mutant trace proves the guard).
      const view = yield* readOpenProject(journal)
      const key = view.tasks.get(secondKey)?.phase._tag === 'Raised' ? itemS : runKey
      const refused = yield* pickup(journal, view, key)
      expect(Result.isFailure(refused)).toBe(true)
      return
    }
    default:
      throw new Error('Unhandled runBudget witness action: ' + next.last)
  }
})

for (const kind of kinds) test('run budget witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    clockOffset = 0
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* projectFor(journal)
    project = Result.getOrThrow(yield* openLeafRun(journal, project, runKey, runOf(budgetFact(5)))).state
    project = Result.getOrThrow(yield* openKeyedRun(journal, project, secondKey, runOf(budgetFact(0, 1)),
      [part(itemS, 'S'), part(itemT, 'T')])).state
    for (const [index, step] of trace.states.slice(1).entries()) {
      const previous = model(trace.states[index]!)
      if (process.env.DEBUG_TRACE) console.log(index, step.action, JSON.stringify(model(step)))
      yield* drive(journal, project, previous, step)
      project = yield* readOpenProject(journal)
      expectConsistent(project)
    }
    const final = model(trace.states.at(-1)!)
    if (kind === 'success') expect(final.aAdded && final.aStopped && final.splitReported > 0).toBe(true)
    if (kind === 'fault') expect([...final.refusals].sort()).toEqual([2, 3, 4, 5, 6, 7])
    if (kind === 'mutant') expect(final.overBudgetStart).toBe(true)
  }).pipe(Effect.provideService(Clock.Clock, clock)))))
)

// H1: one session reports while holding Run A's task: only Run A is charged, Run B stays 0.
test('a session report charges only the run holding its task', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = Result.getOrThrow(yield* openKeyedRun(journal, project, runKey, runOf(budgetFact(10)),
      [part(itemA, 'A')])).state
    project = Result.getOrThrow(yield* openKeyedRun(journal, project, secondKey, runOf(budgetFact(0, 1)),
      [part(itemS, 'S')])).state
    const picked = yield* pickup(journal, project, itemA)
    expect(Result.isSuccess(picked)).toBe(true)
    const reported = yield* reportTotal(journal, yield* readOpenProject(journal), 100)
    const events = yield* journal.eventsAfter(0 as never)
    const history = foldWithHistory(events, null, journalGuidance(journal).snapshot())
    if (history._tag === 'Failure') throw new Error('The journal did not fold')
    expect(runSpentTokens(history.success.history, runKey)).toEqual(TokenCount.make(100))
    expect(runSpentTokens(history.success.history, secondKey)).toEqual(TokenCount.make(0))
    expect(reported.tasks.get(runKey)?.phase._tag).toBe('Raised')
  })))))

// L1: the run's wall time starts at its own opening event, kept in history, not on the task.
test('the run’s wall time starts at its opening event', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = Result.getOrThrow(yield* openKeyedRun(journal, project, runKey, runOf(budgetFact(10)),
      [part(itemA, 'A')])).state
    const root = project.tasks.get(runKey)!
    expect('at' in root).toBe(false)
    const events = yield* journal.eventsAfter(0 as never)
    const folded = foldWithHistory(events, null, journalGuidance(journal).snapshot())
    if (folded._tag === 'Failure') throw new Error('The journal did not fold')
    const opened = events.find((event) => event.line === 'Task' && event.key === runKey && event.from === null)
    expect(runOpenedAt(folded.success.history, runKey)).toEqual(opened?.at)
  })))))

// H3: a dimension is Unlimited when absent; a limit is at least 1; adding an Unlimited
// dimension never creates a 0 limit and never turns Unlimited into Limited.
test('a missing budget dimension is unlimited and a limit is at least 1', () => {
  const limited = Schema.decodeUnknownSync(Budget)({
    tokens: { _tag: 'Limited', max: 5 }, minutes: { _tag: 'Unlimited' },
  })
  expect(Schema.decodeUnknownResult(Budget)({ tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Unlimited' } })._tag).toBe('Failure')
  expect(Schema.decodeUnknownResult(Budget)({ tokens: { _tag: 'Limited', max: 0 }, minutes: { _tag: 'Unlimited' } })._tag).toBe('Failure')
  const added = addBudgetLimit(limited, {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  })
  expect(added.tokens).toEqual({ _tag: 'Limited', max: TokenCount.make(5) })
  expect(added.minutes).toEqual({ _tag: 'Unlimited' })
  const untouched = addBudgetLimit(limited, {
    tokens: { _tag: 'Limited', max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' },
  })
  expect(untouched.minutes).toEqual({ _tag: 'Unlimited' })
  const minutesOnly: Budget = { tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) } }
  expect(budgetSpent(minutesOnly, TokenCount.make(999), 0)).toEqual({ _tag: 'Available' })
  expect(budgetSpent(minutesOnly, TokenCount.make(0), 300_000)).toEqual({ _tag: 'Used' })
  expect(Schema.decodeUnknownResult(Availability)({ _tag: 'Available' })._tag).toBe('Success')
  expect(Schema.decodeUnknownResult(Availability)('Available')._tag).toBe('Failure')
})
