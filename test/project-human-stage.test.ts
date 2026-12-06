// A workflow stage whose reviewer role is served by a Human reaches the person as a wait,
// takes the person's ordinary review facts through the shipped HTTP route, and refuses an AI
// staff or a different human. Holds moves the stage to Done; Breaks returns it with feedback.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit, type AuthenticatedActor } from '../core/actions/project.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { recordTaskCommands } from '../core/actions/task.ts'
import { availableSteps } from '../core/derived/project/next-step.ts'
import { staffingRows } from '../core/derived/project/staff-rows.ts'
import {
  HumanMember, Name, Staff, StaffingPlan, TaskKey, staffOf, taskReviewHuman, taskPromptCriteria,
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
  activateTasks, artifactQuote, promptDirection, send, taskKey,
} from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'

const maker = role('maker')
const human = Schema.decodeUnknownSync(HumanMember)({
  _tag: 'Human', key: 'staff:reviewer', name: 'Owner', roles: [maker.key],
})
const hostStaff = Schema.decodeUnknownSync(AiStaff)({
  ...staff, roles: [host.key, pipeline.key], subagents: 2,
})
const plan: StaffingPlanValue = {
  staff: new Map([[hostStaff.key, hostStaff], [human.key, human]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}

const gitOwner = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const line = (key: ReturnType<typeof TaskKey.make>) => ({ line: 'Task' as const, key })
const resultAt = (read: ReturnType<typeof ReadPosition.make>, key: ReturnType<typeof TaskKey.make>) => ({
  read, ...line(key), move: 'next' as const,
  input: { attempt: 1, summary: 'Result',
    files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }] },
})
const stage = (journal: Parameters<typeof send>[0], project: Project, key: ReturnType<typeof TaskKey.make>) =>
  Effect.gen(function* () {
    let state = (yield* send(journal, project.read, key, host, maker)).state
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

test('a human-served stage waits for the person, takes their review facts, and refuses staff', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const created = (yield* create(journal, [maker])).state
    const staffed = yield* acceptStaffing(journal, created, plan)
    const active = yield* activateTasks(journal, staffed, promptDirection)
    const started = (yield* startWork(journal, active)).state
    const waiting = yield* stage(journal, started, taskKey)
    const task = waiting.tasks.get(taskKey)!
    expect(task.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
    expect(taskReviewHuman(waiting, task)).toMatchObject({ name: 'Owner' })
    expect(waitReasonWords(waiting, task)).toMatchObject({ label: 'Human review' })
    expect(String(waitReasonWords(waiting, task)!.title)).toContain('Owner reviews this stage')
    expect(String(projectTaskWords(waiting, task))).toContain('Human Owner')
    expect(availableSteps(waiting, owner).some((step) =>
      step.for === 'Review' && step.subject._tag === 'Task' && step.subject.task.key === taskKey)).toBe(true)
    expect(renderedText(waitsView({ project: waiting,
      submit: () => Promise.reject(new Error('unused')), go: () => {}, openDirection: () => {} })))
      .toContain('A person owes this review: Owner.')
    expect(staffingRows(waiting).find((row) => row.role.key === maker.key)).toMatchObject({ _tag: 'Human', staff: { name: 'Owner' } })

    // The page form belongs to the owner-as-Human reviewer, and the owner's coordination
    // controls are hidden while that review is owed.
    expect(humanReviewFor(waiting, task)).toMatchObject({ key: human.key })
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

    // An AI staff cannot submit the person's review.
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
      // A different human cannot answer for this person.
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

test('a person sends a stage back with review feedback through the shipped route', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(path)
    gitOwner(dir)
    const created = (yield* create(journal, [maker])).state
    const staffed = yield* acceptStaffing(journal, created, plan)
    const active = yield* activateTasks(journal, staffed, promptDirection)
    const started = (yield* startWork(journal, active)).state
    const key = TaskKey.make('task:human-back')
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
    expect(staffOf(returned, maker.key)).toMatchObject({ _tag: 'Human', name: 'Owner' })
  })))))

test('only the project owner may review a Human-served stage', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    gitOwner(dirname(path))
    const created = (yield* create(journal, [maker])).state
    const reviewer = Schema.decodeUnknownSync(HumanMember)({
      _tag: 'Human', key: 'staff:reviewer', name: 'Reviewer', roles: [maker.key],
    })
    const reviewerPlan: StaffingPlanValue = {
      staff: new Map([[hostStaff.key, hostStaff], [reviewer.key, reviewer]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const staffed = yield* acceptStaffing(journal, created, reviewerPlan)
    const active = yield* activateTasks(journal, staffed, promptDirection)
    const started = (yield* startWork(journal, active)).state
    const waiting = yield* stage(journal, started, taskKey)
    const task = waiting.tasks.get(taskKey)!
    expect(taskReviewHuman(waiting, task)).toMatchObject({ name: 'Reviewer' })
    // The page form and the review step are the owner's only. Here the assigned person is
    // not the owner, so the owner gets no form and keeps the coordination controls.
    expect(humanReviewFor(waiting, task)).toBeUndefined()
    expect(ownerCoordinates(waiting, task)).toBe(true)
    expect(availableSteps(waiting, owner).some((step) =>
      step.for === 'Review' && step.subject._tag === 'Task' && step.subject.task.key === taskKey)).toBe(false)
    const review = (actor: AuthenticatedActor) => Effect.result(submit(journal, {
      read: waiting.read, ...line(taskKey), move: 'review', input: { facts: facts(waiting, taskKey, 'Holds') },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) })))
    // The owner cannot answer for another person, and that person has no owner credential.
    const byOwner = yield* review(ownerAuthority)
    expect(Result.isFailure(byOwner) ? byOwner.failure.code : 'Allowed').toBe('WrongActor')
    const byPerson = yield* review({ _tag: 'Human', actor: { _tag: 'Human' }, name: Name.make('Reviewer') })
    expect(Result.isFailure(byPerson) ? byPerson.failure.code : 'Allowed').toBe('WrongActor')
  })))))
