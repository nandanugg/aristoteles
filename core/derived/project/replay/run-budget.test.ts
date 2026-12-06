// The runBudget witness: a run has one concurrency slot and a budget of tokens and wall
// minutes. An item spends both when it starts; a spent budget refuses a pickup until the
// owner raises Budget and adds to it. Every action in the success, fault and mutant traces
// drives the real task commands, and each state is checked with the shared derivations.
// The mutant ignores the budget guard, so the engine's refusal of its over-budget pickup is
// the proof that the real guard is stricter than the model mutant.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, host, open, ownerInput, session, staffInput, startFixtureSession, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reportSessionUsage, reviewAs } from '../../../../src/store/task.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  BudgetMinutes, Direction, TaskKey, TokenCount, parentOf, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'runBudget'
const kinds = ['success', 'fault', 'mutant'] as const

type ModelState = {
  readonly first: 'Queued' | 'Running' | 'Done'
  readonly second: 'Queued' | 'Running' | 'Done'
  readonly limitTokens: number
  readonly limitMinutes: number
  readonly spentTokens: number
  readonly spentMinutes: number
  readonly raised: boolean
  readonly ownerAdded: boolean
  readonly staffAdded: boolean
  readonly overBudgetStart: boolean
  readonly refusals: readonly number[]
}
const model = (step: { readonly state: unknown }): ModelState => step.state as ModelState
const actorOf = (step: { readonly picks: Readonly<Record<string, unknown>> }): string | null => {
  const actor = step.picks.actor as { readonly tag?: string; readonly value?: unknown } | undefined
  return actor?.tag === 'Some' ? String(actor.value) : null
}

const runDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  name: 'Meter the run', summary: 'Work two items under one budget.',
  text: 'Work each item the run names.',
  standards: [],
  facts: ['budget', 'concurrency', 'mode', 'Item'],
  stages: [
    { ...direction.stages[0], name: 'Change set', work: 'Name each item once.' },
    { ...direction.stages[0], name: 'Work', work: 'Do the item.' },
  ],
})
const part = (task: Of<typeof TaskKey>, item: string, name = 'Item ' + item) => ({
  task, name, goal: 'Do ' + item + '.', role: host.key,
  order: { _tag: 'Independent' as const }, why: 'One item.', facts: [{ name: 'Item', value: item }],
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'The run works two items.', reviewFit: 'One review reads both items.', parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const started = (yield* startWork(journal, yield* activateTasks(journal, opened.state, runDirection))).state
  return (yield* startFixtureSession(journal, started)).state
})

const runKey = TaskKey.make('task:run-budget')
const itemA = TaskKey.make('task:item-a')
const itemB = TaskKey.make('task:item-b')

const openRun = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, runKey)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft, name: 'Metered run', goal: 'Work two items under a budget.',
      facts: [
        { name: 'budget', value: { tokens: TokenCount.make(5), minutes: BudgetMinutes.make(5) } },
        { name: 'concurrency', value: '1' },
        { name: 'mode', value: 'Fast' },
      ],
      partition: plan(part(itemA, 'A'), part(itemB, 'B')),
    },
  })).state
})

const pickup = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.result(staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} }))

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
    const assigned = (yield* startChild(journal, ready, key, session, 'Review')).state
    return (yield* submit(journal, {
      ...line(key), read: assigned.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line(key))) }))).state
  })

const budgetQuote = {
  _tag: 'Quote' as const, file: 'artifact-A', lines: { first: 1, last: 1 }, text: 'A',
  source: { _tag: 'None' as const }, target: { _tag: 'None' as const },
}

const raiseBudget = (journal: Journal, project: Project) => ownerInput(journal, {
  read: project.read, line: 'Task', key: runKey, move: 'raise',
  input: { attempt: 1, reason: 'Budget', evidence: [budgetQuote], found: { _tag: 'None' } },
})

const addBudget = (journal: Journal, project: Project, who: 'owner' | 'staff') => {
  const request = {
    read: project.read, line: 'Task', key: runKey, move: 'addBudget',
    input: { value: { tokens: TokenCount.make(5), minutes: BudgetMinutes.make(5) } },
  }
  return who === 'owner' ? Effect.result(ownerInput(journal, request)) : Effect.result(staffInput(journal, request))
}

// Drive one model action against the real engine. The model's `raised` is the run's need
// for an owner raise, which the engine states as its own Split -> Raised move before the
// first addBudget; every pickup is attempted at the same read the trace state describes.
const drive = (journal: Journal, project: Project, previous: ModelState, step: {
  readonly picks: Readonly<Record<string, unknown>>; readonly state: unknown
}) => Effect.gen(function* () {
  const next = model(step)
  if (next.first === 'Running' && previous.first === 'Queued') {
    const picked = yield* pickup(journal, project, itemA)
    if (Result.isFailure(picked)) throw new Error('Pickup refused: ' + picked.failure.code + ' ' + picked.failure.why)
    return
  }
  if (next.first === 'Done' && previous.first === 'Running') {
    yield* finishWorking(journal, project, itemA, 'A')
    // The completed attempt's measured spend is what makes the budget spent.
    yield* reportSessionUsage(journal, TokenCount.make(5))
    return
  }
  if (next.second === 'Running' && previous.second === 'Queued') {
    const picked = yield* pickup(journal, project, itemB)
    if (next.overBudgetStart) {
      // The mutant starts an over-budget item; the engine refuses it.
      expect(Result.isFailure(picked)).toBe(true)
      if (Result.isFailure(picked)) expect(picked.failure.code).toBe('WrongMove')
      return
    }
    expect(Result.isSuccess(picked)).toBe(true)
    return
  }
  if (next.second === 'Done' && previous.second === 'Running') {
    yield* finishWorking(journal, project, itemB, 'B')
    return
  }
  if (next.limitTokens > previous.limitTokens) {
    const raised = yield* Effect.result(raiseBudget(journal, project))
    if (Result.isFailure(raised)) throw new Error('Raise refused: ' + raised.failure.code + ' ' + raised.failure.why)
    const view = yield* readOpenProject(journal)
    const added = yield* addBudget(journal, view, actorOf(step) === 'Staff' ? 'staff' : 'owner')
    expect(Result.isSuccess(added)).toBe(true)
    return
  }
  const fresh = next.refusals.filter((reason) => !previous.refusals.includes(reason))
  if (fresh.includes(3)) {
    const refused = yield* addBudget(journal, project, 'staff')
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('WrongActor')
    return
  }
  if (fresh.includes(1)) {
    const refused = yield* pickup(journal, project, itemB)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('NoCapacity')
    return
  }
  if (fresh.includes(2)) {
    const refused = yield* pickup(journal, project, itemB)
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toContain('budget')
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
      yield* drive(journal, project, previous, step)
      project = yield* readOpenProject(journal)
      expectConsistent(project)
    }
    const final = model(trace.states.at(-1)!)
    if (kind === 'success') {
      expect(final.first).toBe('Done')
      expect(final.second).toBe('Done')
      expect(final.refusals).toEqual([])
    }
    if (kind === 'fault') {
      expect([...final.refusals].sort()).toEqual([1, 2, 3])
      expect(final.second).toBe('Done')
      expect(project.tasks.get(itemB)?.phase._tag).toBe('Done')
    }
    if (kind === 'mutant') {
      expect(final.overBudgetStart).toBe(true)
      // The engine's budget guard refused the pickup the mutant allowed.
      expect(project.tasks.get(itemB)?.phase._tag).toBe('Sent')
    }
  })))))
