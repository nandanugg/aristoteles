// The runBudget witness: a run's budget has two dimensions, each Unlimited or a positive
// Limited limit. Only the run holding a session's task is charged by its report; a spent run
// raises Budget by itself in the same transaction; the owner extends it (an Unlimited
// dimension stays Unlimited) or takes the collected result as is. The mutant drops the guard
// that refuses a start on a spent run, so the engine's refusal proves the real guard.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, host, open, ownerInput, staffInput, startFixtureSession, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Budget, BudgetMinutes, Direction, PositiveTokens, TaskKey, TokenCount, addBudgetLimit, budgetSpent,
  parentOf, type Of, type Project,
} from '../../../schema/project.ts'
import { runOpenedAt, runSpentTokens } from '../../../state/history.ts'
import { foldWithHistory } from '../../../state/project.ts'
import type { Journal } from '../../../services/project.ts'
import { waitReason } from '../waits.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'runBudget'
const kinds = ['success', 'fault', 'mutant'] as const

type ModelState = {
  readonly aLimit: number
  readonly aMinutesUnlimited: boolean
  readonly aSpent: number
  readonly aRaised: boolean
  readonly aAdded: boolean
  readonly aTaken: boolean
  readonly bSpent: number
  readonly bRaised: boolean
  readonly held: number
  readonly partA: boolean
  readonly reported: number
  readonly refusals: readonly number[]
  readonly overBudgetStart: boolean
}
const model = (step: { readonly state: unknown }): ModelState => step.state as ModelState
const nextSummary = (step: { readonly state: unknown }) => {
  const value = model(step)
  return { held: value.held, partA: value.partA, spent: value.aSpent, raised: value.aRaised, reported: value.reported,
    refusals: value.refusals, limit: value.aLimit, taken: value.aTaken }
}

const runDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Meter the run', summary: 'Work the items under one budget.',
  text: 'Work each item the run names.',
  standards: [],
  facts: ['budget', 'concurrency', 'mode', 'Item'],
  stages: [
    { ...direction.stages[0], name: 'Change set', work: 'Name each item once.' },
    { ...direction.stages[0], name: 'Work', work: 'Do the item.' },
  ],
})
const part = (task: Of<typeof TaskKey>, item: string) => ({
  task, name: 'Item ' + item, goal: 'Do ' + item + '.', role: host.key,
  order: { _tag: 'Independent' as const }, why: 'One item.', facts: [{ name: 'Item', value: item }],
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'The run works the items.', reviewFit: 'One review reads them.', parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const runKey = TaskKey.make('task:run-budget')
const itemA = TaskKey.make('task:item-a')
const itemB = TaskKey.make('task:item-b')
const itemC = TaskKey.make('task:item-c')

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, runDirection))).state
  return (yield* startFixtureSession(journal, started)).state
})

const budgetFact = (tokens: number) => ({
  tokens: tokens === 0 ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: PositiveTokens.make(tokens) },
  minutes: { _tag: 'Unlimited' as const },
})

const openRun = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, runKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft, name: 'Metered run', goal: 'Work the items under a budget.',
      facts: [
        { name: 'budget', value: budgetFact(10) },
        { name: 'concurrency', value: '2' },
        { name: 'mode', value: 'Fast' },
      ],
      partition: plan(part(itemA, 'A'), part(itemB, 'B'), part(itemC, 'C')),
    },
  })).state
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
        attempt: Number(phase.attempt.number), summary: 'Finished ' + item,
        files: [{ path: 'artifact-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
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

const addBudget = (journal: Journal, project: Project, who: 'owner' | 'staff', tokens: number, minutes: number) => {
  const request = {
    read: project.read, line: 'Task', key: runKey, move: 'addBudget',
    input: { value: {
      tokens: tokens === 0 ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: PositiveTokens.make(tokens) },
      minutes: minutes === 0 ? { _tag: 'Unlimited' as const } : { _tag: 'Limited' as const, max: BudgetMinutes.make(minutes) },
    } },
  }
  return who === 'owner' ? Effect.result(ownerInput(journal, request)) : Effect.result(staffInput(journal, request))
}

const takeAsIs = (journal: Journal, project: Project) => Effect.result(ownerInput(journal, {
  read: project.read, line: 'Task', key: runKey, move: 'takeAsIs', input: { why: 'Take the collected parts.' },
}))

// Drive one model action against the real engine, dispatching on what changed.
const drive = (journal: Journal, project: Project, previous: ModelState, step: {
  readonly picks: Readonly<Record<string, unknown>>; readonly state: unknown
}) => Effect.gen(function* () {
  const next = model(step)
  const fresh = (value: number) => next.refusals.includes(value) && !previous.refusals.includes(value)
  if (fresh(5)) {
    // Opening a run with a 0 dimension is refused: a limit is at least 1.
    const { key: draftKey, ...draft } = draftFor(project, TaskKey.make('task:zero-run'))
    const refused = yield* Effect.result(ownerInput(journal, {
      line: 'Task', key: draftKey, read: project.read, move: 'open',
      input: { _tag: 'Partition', ...draft, name: 'Zero run', goal: 'Refuse a zero limit.',
        facts: [{ name: 'budget', value: {
          tokens: { _tag: 'Limited', max: 0 as Of<typeof PositiveTokens> },
          minutes: { _tag: 'Unlimited' },
        } }],
        partition: plan(part(TaskKey.make('task:zero-a'), 'Z')) },
    }))
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('InvalidInput')
    return
  }
  if (fresh(4)) {
    const refused = yield* addBudget(journal, yield* readOpenProject(journal), 'owner', 0, 0)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('InvalidInput')
    return
  }
  if (fresh(3)) {
    const refused = yield* addBudget(journal, yield* readOpenProject(journal), 'staff', 5, 0)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('WrongActor')
    return
  }
  if (fresh(6)) {
    const refused = yield* takeAsIs(journal, yield* readOpenProject(journal))
    expect(Result.isFailure(refused)).toBe(true)
    return
  }
  if (fresh(2) || (next.overBudgetStart && !previous.overBudgetStart)) {
    // A start on a spent run: the engine refuses it, and the run's parts show the Budget wait.
    const view = yield* readOpenProject(journal)
    const refused = yield* pickup(journal, view, itemC)
    expect(Result.isFailure(refused)).toBe(true)
    expect(waitReason(view, view.tasks.get(itemC)!)._tag).toBe('Budget')
    return
  }
  if (next.aLimit > previous.aLimit) {
    const refused = yield* addBudget(journal, yield* readOpenProject(journal), 'owner', next.aLimit - previous.aLimit, 0)
    expect(Result.isSuccess(refused)).toBe(true)
    const budget = (yield* readOpenProject(journal)).tasks.get(runKey)?.facts.find(({ name }) => name === 'budget')?.value
    expect(typeof budget === 'string' ? undefined : budget?.minutes._tag).toBe('Unlimited')
    return
  }
  if (next.aSpent > previous.aSpent) {
    const reported = yield* reportTotal(journal, yield* readOpenProject(journal), next.reported)
    const root = reported.tasks.get(runKey)?.phase
    expect(root?._tag === 'Raised' && root.cause._tag === 'Budget').toBe(next.aRaised)
    return
  }
  if (next.reported > previous.reported) {
    // A report while the session holds no task: no run is charged and nothing raises.
    const reported = yield* reportTotal(journal, yield* readOpenProject(journal), next.reported)
    expect(reported.tasks.get(runKey)?.phase._tag).not.toBe('Raised')
    return
  }
  if (next.held > previous.held) {
    const key = next.held === 1 ? itemA : next.held === 2 ? itemB : itemC
    const picked = yield* pickup(journal, yield* readOpenProject(journal), key)
    if (Result.isFailure(picked)) console.log('pickup refused', key, picked.failure)
    expect(Result.isSuccess(picked)).toBe(true)
    return
  }
  if (next.partA && !previous.partA) {
    yield* finishWorking(journal, yield* readOpenProject(journal), itemA, 'A')
    return
  }
  if (next.aTaken && !previous.aTaken) {
    const taken = yield* takeAsIs(journal, yield* readOpenProject(journal))
    expect(Result.isSuccess(taken)).toBe(true)
    const phase = (yield* readOpenProject(journal)).tasks.get(runKey)?.phase
    expect(phase?._tag).toBe('Done')
    if (phase?._tag === 'Done') {
      expect(phase.result._tag).toBe('CollectedResults')
      if (phase.result._tag === 'CollectedResults') expect(phase.result.results[0]?.task).toBe(itemA)
    }
    return
  }
})

for (const kind of kinds) test('run budget witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* openRun(journal, yield* projectFor(journal))
    expect(parentOf(project, itemA)?.key).toBe(runKey)
    for (const [index, step] of trace.states.slice(1).entries()) {
      const previous = model(trace.states[index]!)
      if (process.env.DEBUG_TRACE) console.log(index, step.action, JSON.stringify(nextSummary(step)))
      yield* drive(journal, project, previous, step)
      project = yield* readOpenProject(journal)
      expectConsistent(project)
    }
    const final = model(trace.states.at(-1)!)
    if (kind === 'success') expect(final.aAdded && final.partA).toBe(true)
    if (kind === 'fault') expect([...final.refusals].sort()).toEqual([2, 3, 4, 5, 6])
    if (kind === 'mutant') expect(final.overBudgetStart).toBe(true)
  })))))

// H1: one session reports while holding Run A's task: only Run A is charged, Run B stays 0.
test('a session report charges only the run holding its task', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const base = yield* projectFor(journal)
    const withA = yield* openRun(journal, base)
    const secondKey = TaskKey.make('task:second-run')
    const { key: draftKey, ...draft } = draftFor(withA, secondKey)
    const project = (yield* ownerInput(journal, {
      line: 'Task', key: draftKey, read: withA.read, move: 'open',
      input: { _tag: 'Partition', ...draft, name: 'Second run', goal: 'Stay uncharged.',
        facts: [{ name: 'budget', value: budgetFact(10) }, { name: 'mode', value: 'Fast' }],
        partition: plan(part(TaskKey.make('task:second-a'), 'S')) },
    })).state
    const picked = yield* pickup(journal, project, itemA)
    expect(Result.isSuccess(picked)).toBe(true)
    const reported = yield* reportTotal(journal, yield* readOpenProject(journal), 100)
    const events = yield* journal.eventsAfter(0 as never)
    const history = foldWithHistory(events)
    if (history._tag === 'Failure') throw new Error('The journal did not fold')
    expect(runSpentTokens(history.success.history, runKey)).toBe(TokenCount.make(100))
    expect(runSpentTokens(history.success.history, secondKey)).toBe(TokenCount.make(0))
    expect(reported.tasks.get(runKey)?.phase._tag).toBe('Raised')
  })))))

// L1: the run's wall time starts at its own opening event, kept in history, not on the task.
test('the run’s wall time starts at its opening event', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* openRun(journal, yield* projectFor(journal))
    const root = project.tasks.get(runKey)!
    expect('at' in root).toBe(false)
    const events = yield* journal.eventsAfter(0 as never)
    const folded = foldWithHistory(events)
    if (folded._tag === 'Failure') throw new Error('The journal did not fold')
    const opened = events.find((event) => event.line === 'Task' && event.key === runKey && event.from === null)
    expect(runOpenedAt(folded.success.history, runKey)).toEqual(opened?.at)
  })))))

// H3: a dimension is Unlimited when absent; a limit is at least 1; adding an Unlimited
// dimension never creates a 0 limit.
test('a missing budget dimension is unlimited and a limit is at least 1', () => {
  const limited = Schema.decodeUnknownSync(Budget)({
    tokens: { _tag: 'Limited', max: 5 }, minutes: { _tag: 'Unlimited' },
  })
  expect(Schema.decodeUnknownResult(Budget)({ tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Unlimited' } })._tag).toBe('Failure')
  expect(Schema.decodeUnknownResult(Budget)({ tokens: { _tag: 'Limited', max: 0 }, minutes: { _tag: 'Unlimited' } })._tag).toBe('Failure')
  const added = addBudgetLimit(limited, {
    tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) },
  })
  expect(added.tokens).toEqual({ _tag: 'Limited', max: PositiveTokens.make(5) })
  expect(added.minutes).toEqual({ _tag: 'Limited', max: BudgetMinutes.make(5) })
  const untouched = addBudgetLimit(limited, {
    tokens: { _tag: 'Limited', max: PositiveTokens.make(5) }, minutes: { _tag: 'Unlimited' },
  })
  expect(untouched.minutes).toEqual({ _tag: 'Unlimited' })
  const minutesOnly: Budget = { tokens: { _tag: 'Unlimited' }, minutes: { _tag: 'Limited', max: BudgetMinutes.make(5) } }
  expect(budgetSpent(minutesOnly, TokenCount.make(999), 0)).toBe('Available')
  expect(budgetSpent(minutesOnly, TokenCount.make(0), 300_000)).toBe('Used')
})
