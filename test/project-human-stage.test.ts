// A workflow stage whose direction marks the reviewer Owner reaches the owner as a wait,
// takes the owner's ordinary review facts through the shipped HTTP route, and refuses an AI
// staff or a different human. Holds moves the stage to Done; Breaks returns it with feedback.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../core/actions/project.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { recordTaskCommands } from '../core/actions/task.ts'
import { availableSteps } from '../core/derived/project/next-step.ts'
import { staffingRows } from '../core/derived/project/staff-rows.ts'
import {
  Direction, Name, StaffingPlan, TaskKey, staffOf, taskPromptCriteria,
  type Project, type StaffingPlan as StaffingPlanValue,
  AiStaff } from '../core/schema/project.ts'
import { projectTaskWords, waitReasonWords } from '../adapters/words/project.ts'
import { waitsView } from '../adapters/web/app/project-waits.ts'
import { humanReviewFacts, humanReviewFor, ownerCoordinates } from '../adapters/web/app/task.ts'
import {
  create, host, open, owner, pipeline, role, session, staff, staffInput, subscription, withJournal,
} from '../src/store/project.probe.ts'
import { acceptStaffing } from '../src/store/proposal.probe.ts'
import { ownerAuthority } from '../src/store/question.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, taskKey,
} from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'

const maker = role('maker')
const hostStaff = Schema.decodeUnknownSync(AiStaff)({
  ...staff, roles: [host.key, pipeline.key, maker.key], subagents: 2,
})
const plan: StaffingPlanValue = {
  staff: new Map([[hostStaff.key, hostStaff]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}
// The stage's direction marks the owner as its reviewer.
const ownerDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  stages: promptDirection.stages.map((stage) => ({ ...stage, reviewer: { _tag: 'Owner' as const } })),
})

const gitOwner = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const line = (key: ReturnType<typeof TaskKey.make>) => ({ line: 'Task' as const, key })
const resultAt = (read: Project['read'], key: ReturnType<typeof TaskKey.make>) => ({
  read, ...line(key), move: 'next' as const,
  input: { attempt: 1, summary: 'Result',
    files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }] },
})
// Open an owner-reviewed stage and move it to its waiting review.
const stage = (journal: Parameters<typeof submit>[0], project: Project, key: ReturnType<typeof TaskKey.make>) =>
  Effect.gen(function* () {
    const { key: task, ...draft } = draftFor(project, key, host, pipeline)
    let state = (yield* submit(journal, {
      read: project.read, line: 'Task', key: task, move: 'open',
      input: { _tag: 'Brief', ...draft, reviewer: { _tag: 'Owner' } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {} }, session)).state
    state = (yield* staffInput(journal, resultAt(state.read, key), session)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const facts = (project: Project, key: ReturnType<typeof TaskKey.make>, verdict: 'Holds' | 'Breaks') => {
  const task = project.tasks.get(key)!
  const criteria = taskPromptCriteria(project, task)
  return {
    outcomes: criteria.map((criterion) => ({
      _tag: criterion._tag === 'Rule' ? verdict : 'Holds',
      criterion,
      evidence: artifactQuote,
    })),
    findings: [],
  }
}

const renderedText = (node: unknown): string => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(renderedText).join('')
  if (node !== null && typeof node === 'object') {
    const vnode = node as { type?: unknown; props?: { children?: unknown } }
    if (typeof vnode.type === 'function')
      return renderedText((vnode.type as (props: Record<string, unknown>) => unknown)(vnode.props ?? {}))
    return renderedText(vnode.props?.children ?? '')
  }
  return ''
}

test('an owner-reviewed stage waits for the owner, takes their review facts, and refuses staff', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const created = (yield* create(journal, [maker])).state
    const staffed = yield* acceptStaffing(journal, created, plan)
    const active = yield* activateTasks(journal, staffed, ownerDirection)
    const started = (yield* startWork(journal, active)).state
    const waiting = yield* stage(journal, started, taskKey)
    const task = waiting.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
    expect(task.reviewer).toEqual({ _tag: 'Owner' })
    expect(task.reviewerResponsibility).toEqual({ _tag: 'None' })
    expect(waitReasonWords(waiting, task)).toMatchObject({ label: 'Waiting for you' })
    expect(String(waitReasonWords(waiting, task)!.title)).toContain('The owner reviews this stage')
    expect(String(projectTaskWords(waiting, task))).toContain('Reviewer Owner')
    expect(availableSteps(waiting, owner).some((step) =>
      step.for === 'Review' && step.subject._tag === 'Task' && step.subject.task.key === taskKey)).toBe(true)
    expect(renderedText(waitsView({ project: waiting,
      submit: () => Promise.reject(new Error('unused')), go: () => {}, openDirection: () => {} })))
      .toContain('The owner owes this review.')
    expect(staffingRows(waiting).find((row) => row.role.key === maker.key)).toMatchObject({ _tag: 'Staffed' })

    // The page form belongs to the owner reviewer, and the owner's coordination controls
    // are hidden while that review is owed.
    expect(humanReviewFor(waiting, task)).toMatchObject({ name: 'Owner' })
    expect(ownerCoordinates(waiting, task)).toBe(false)
    const holding = humanReviewFacts(waiting, task, 'Holds', artifactQuote)
    expect(Result.isSuccess(holding)).toBe(true)
    if (Result.isSuccess(holding)) {
      expect(holding.success.outcomes.every((outcome) => outcome._tag === 'Holds')).toBe(true)
      expect(holding.success.findings).toEqual([])
    }
    const breaking = humanReviewFacts(waiting, task, 'Breaks', artifactQuote, '  The result misses a criterion.  ')
    expect(Result.isSuccess(breaking)).toBe(true)
    if (Result.isSuccess(breaking)) {
      expect(breaking.success.outcomes.every((outcome) => outcome._tag === 'Breaks')).toBe(true)
      expect(breaking.success.findings).toMatchObject([{ text: 'The result misses a criterion.' }])
    }

    // An AI staff cannot submit the owner's review.
    const denied = yield* Effect.result(staffInput(journal, {
      read: waiting.read, ...line(taskKey), move: 'review', input: { facts: facts(waiting, taskKey, 'Holds') },
    }))
    expect(Result.isFailure(denied) ? denied.failure.code : 'Allowed').toBe('WrongActor')

    const server = yield* Effect.promise(() => startProjectServer(dir, { ARISTOTELES_DB: path }, 0))
    try {
      const post = (value: unknown) => fetch(new URL('api/project/submissions', server.url), {
        method: 'POST',
        headers: { origin: server.url.origin, 'content-type': 'application/json' },
        body: JSON.stringify(value),
      })
      // A different human cannot answer for the owner.
      const other = yield* Effect.result(submit(journal, {
        read: waiting.read, ...line(taskKey), move: 'review', input: { facts: facts(waiting, taskKey, 'Holds') },
      }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({
        _tag: 'Human' as const, actor: { _tag: 'Human' as const }, name: Name.make('Someone else'),
      }) })))
      expect(Result.isFailure(other) ? other.failure.code : 'Allowed').toBe('WrongActor')

      const accepted = yield* Effect.promise(() => post({
        read: waiting.read, ...line(taskKey), move: 'review',
        input: { facts: facts(waiting, taskKey, 'Holds') },
      }))
      expect(accepted.status).toBe(200)
      expect(yield* Effect.promise(() => accepted.json())).toMatchObject([{ line: 'Task', key: taskKey, from: 'Reviewing', move: 'next' }])
    } finally { server.stop() }
    const done = yield* readOpenProject(journal)
    expect(done.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
  })))))

test('the owner sends a stage back with review feedback through the shipped route', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const created = (yield* create(journal, [maker])).state
    const staffed = yield* acceptStaffing(journal, created, plan)
    const active = yield* activateTasks(journal, staffed, ownerDirection)
    const started = (yield* startWork(journal, active)).state
    const key = TaskKey.make('task:owner-back')
    const waiting = yield* stage(journal, started, key)
    const server = yield* Effect.promise(() => startProjectServer(dir, { ARISTOTELES_DB: path }, 0))
    try {
      const response = yield* Effect.promise(() => fetch(new URL('api/project/submissions', server.url), {
        method: 'POST',
        headers: { origin: server.url.origin, 'content-type': 'application/json' },
        body: JSON.stringify({ read: waiting.read, line: 'Task', key, move: 'review',
          input: { facts: facts(waiting, key, 'Breaks') } }),
      }))
      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toMatchObject([{ line: 'Task', key, from: 'Reviewing', move: 'back' }])
    } finally { server.stop() }
    const returned = yield* readOpenProject(journal)
    const phase = returned.tasks.get(key)?.phase
    expect(phase?._tag).toBe('Working')
    expect(phase?._tag === 'Working' ? phase.attempt.feedback : undefined).toMatchObject({ _tag: 'Review' })
    expect(staffOf(returned, maker.key)).toMatchObject({ _tag: 'Staff', key: hostStaff.key })
  })))))

test('only the project owner may review an owner-reviewed stage', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    gitOwner(dirname(path))
    const created = (yield* create(journal, [maker])).state
    // (a) Staffing refuses a Human member: the map holds AI staff only.
    const personAttempt = Schema.decodeUnknownResult(StaffingPlan)({
      staff: new Map([[hostStaff.key, hostStaff],
        ['staff:person', { _tag: 'Human', key: 'staff:person', name: 'Reviewer', roles: [maker.key] }]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    expect(Result.isFailure(personAttempt)).toBe(true)

    // (b) The owner serves the owner-reviewed stage; another Human cannot answer for them.
    const staffed = yield* acceptStaffing(journal, created, plan)
    const active = yield* activateTasks(journal, staffed, ownerDirection)
    const started = (yield* startWork(journal, active)).state
    const waiting = yield* stage(journal, started, taskKey)
    const task = waiting.tasks.get(taskKey)!
    expect(task.reviewer).toEqual({ _tag: 'Owner' })
    const byOtherHuman = yield* Effect.result(submit(journal, {
      read: waiting.read, ...line(taskKey), move: 'review', input: { facts: facts(waiting, taskKey, 'Holds') },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({
      _tag: 'Human' as const, actor: { _tag: 'Human' as const }, name: Name.make('Someone else'),
    }) })))
    expect(Result.isFailure(byOtherHuman) ? byOtherHuman.failure.code : 'Allowed').toBe('WrongActor')

    // (c) When AI staff serves the reviewer role, the owner cannot take that review.
    const aiStageKey = TaskKey.make('task:ai-stage')
    const aiWaiting = yield* Effect.gen(function* () {
      const { key: aiTask, ...draft } = draftFor(yield* readOpenProject(journal), aiStageKey, host, pipeline)
      let state = (yield* submit(journal, {
        read: (yield* readOpenProject(journal)).read, line: 'Task', key: aiTask, move: 'open',
        input: { _tag: 'Brief', ...draft },
      }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))).state
      state = (yield* staffInput(journal, { read: state.read, ...line(aiStageKey), move: 'next', input: {} }, session)).state
      state = (yield* staffInput(journal, resultAt(state.read, aiStageKey), session)).state
      return (yield* recordTaskCommands(journal, aiStageKey, state.read, [])).state
    })
    const aiTask = aiWaiting.tasks.get(aiStageKey)!
    expect(aiTask.reviewer).toMatchObject({ _tag: 'Role' })
    const byOwner = yield* Effect.result(submit(journal, {
      read: aiWaiting.read, ...line(aiStageKey), move: 'review',
      input: { facts: facts(aiWaiting, aiStageKey, 'Holds') },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) })))
    expect(Result.isFailure(byOwner) ? byOwner.failure.code : 'Allowed').toBe('WrongActor')
  })))))
