// The humanStage witness: a workflow stage whose direction marks the reviewer Owner. The
// existing owner party owes the review: the stage shows in Waits for you, and the owner's
// holds or breaks facts move it next or back. AI staff and a person who is not the owner are
// refused; a held stage has one review and no stale return or duplicate. Each witness action
// is driven against the real task commands. The mutant lets a non-owner review land, so the
// real engine's refusal is the disagreement it proves.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import {
  create, host, open, owner, pipeline, role, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection } from '../../../../src/store/task.probe.ts'
import { Authority, submit, type AuthenticatedActor } from '../../../actions/project.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { availableSteps } from '../../../derived/project/next-step.ts'
import {
  AiStaff, Direction, EventNumber, Name, TaskKey, taskPromptCriteria,
  type Of, type Project, type StaffingPlan as StaffingPlanValue,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'humanStage'
const kinds = ['success', 'fault', 'mutant'] as const

type ModelState = {
  readonly servedBy: 'Staff' | 'Owner'
  readonly phase: 'Working' | 'Reviewing' | 'Done' | 'Back'
  readonly reviews: readonly { readonly by: string; readonly verdict: string }[]
  readonly refused: readonly number[]
}
const model = (step: { readonly state: unknown }): ModelState => step.state as ModelState

const maker = role('maker')
// The direction marks its stage as reviewed by the owner; staffing stays AI staff only.
const ownerDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  stages: promptDirection.stages.map((stage) => ({ ...stage, reviewer: { _tag: 'Owner' as const } })),
})
const ai = Schema.decodeUnknownSync(AiStaff)({ ...staff, roles: [host.key, pipeline.key, maker.key], subagents: 2 })
type StaffEntry = StaffingPlanValue['staff'] extends ReadonlyMap<infer K, infer V> ? readonly [K, V] : never
const plan: StaffingPlanValue = {
  staff: new Map<StaffEntry[0], StaffEntry[1]>([[ai.key, ai]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [maker])
  const staffed = yield* acceptStaffing(journal, opened.state, plan)
  const active = yield* activateTasks(journal, staffed, ownerDirection)
  return (yield* startWork(journal, active)).state
})

const line = (key: Of<typeof TaskKey>) => ({ line: 'Task' as const, key })
const resultAt = (read: Project['read'], key: Of<typeof TaskKey>) => ({
  read, ...line(key), move: 'next' as const,
  input: {
    attempt: 1, summary: 'Result',
    files: [{ path: 'artifact', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }],
  },
})

// Open an owner-reviewed stage and begin its attempt.
const openStage = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const { key: task, ...draft } = draftFor(project, key, host, pipeline)
  const sent = yield* submit(journal, {
    read: project.read, line: 'Task', key: task, move: 'open',
    input: { _tag: 'Brief', ...draft, reviewer: { _tag: 'Owner' } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
  return (yield* staffInput(journal, { read: sent.state.read, ...line(key), move: 'next', input: {} }, session)).state
})

// The work report: the stage becomes Reviewing, waiting for the owner.
const finishWork = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const reported = yield* staffInput(journal, resultAt(project.read, key), session)
  return (yield* recordTaskCommands(journal, key, reported.state.read, [])).state
})

const facts = (project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing the stage')
  return {
    outcomes: taskPromptCriteria(project, task).map((criterion) => ({
      _tag: criterion._tag === 'Rule' ? verdict : 'Holds' as const, criterion, evidence: artifactQuote,
    })),
    findings: [],
  }
}

const ownerAuthority: AuthenticatedActor = { _tag: 'Human', actor: { _tag: 'Human' }, name: owner.name }
const otherAuthority: AuthenticatedActor = { _tag: 'Human', actor: { _tag: 'Human' }, name: Name.make('Someone else') }
const staffAuthority: AuthenticatedActor = { _tag: 'Staff', session }

const review = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks',
  actor: AuthenticatedActor,
) => submit(journal, {
  read: project.read, ...line(key), move: 'review', input: { facts: facts(project, key, verdict) },
}).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))

const refusalCode = (result: Result.Result<unknown, { readonly code: string }>): string | undefined =>
  Result.isFailure(result) ? result.failure.code : undefined

for (const kind of kinds) test('human stage witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    let project = yield* projectFor(journal)
    const stage = TaskKey.make('task:owner-stage-' + kind)
    project = yield* openStage(journal, project, stage)
    const refused = new Set<number>()
    let held = false
    let mutantRefused = false
    let queuedIn: Of<typeof EventNumber> | undefined
    for (const step of trace.states.slice(1)) {
      if (step.action === '') continue
      switch (step.action) {
        case 'aiWorks':
          project = yield* finishWork(journal, project, stage)
          break
        case 'assignOwner': {
          // The direction's owner reviewer is the existing owner party; there is no assign
          // move. The wait shows in the owner's steps.
          const task = project.tasks.get(stage)
          if (!task) throw new Error('Missing the stage')
          expect(task.reviewer).toEqual({ _tag: 'Owner' })
          if (task.phase._tag === 'Reviewing')
            expect(availableSteps(project, owner).some((step) => step.for === 'Review' &&
              step.subject._tag === 'Task' && step.subject.task.key === stage)).toBe(true)
          break
        }
        case 'ownerHolds':
        case 'ownerBreaks': {
          const phase = project.tasks.get(stage)?.phase
          if (phase?._tag === 'Reviewing' && phase.assignment._tag === 'Waiting')
            queuedIn = phase.assignment.queuedIn
          project = (yield* review(journal, project, stage,
            step.action === 'ownerHolds' ? 'Holds' : 'Breaks', ownerAuthority)).state
          held = step.action === 'ownerHolds'
          break
        }
        case 'tryAiReview': {
          const result = yield* Effect.result(review(journal, project, stage, 'Holds', staffAuthority))
          expect(refusalCode(result)).toBe('WrongActor')
          refused.add(1)
          break
        }
        case 'tryNonOwnerReview': {
          const result = yield* Effect.result(review(journal, project, stage, 'Holds', otherAuthority))
          expect(refusalCode(result)).toBe('WrongActor')
          refused.add(2)
          if (kind === 'mutant') mutantRefused = true
          break
        }
        case 'tryDuplicate': {
          const result = yield* Effect.result(review(journal, project, stage, 'Holds', ownerAuthority))
          expect(refusalCode(result)).toBe('WrongActor')
          refused.add(3)
          break
        }
        case 'tryStaleBack': {
          // A break decided before the hold arrives after it: the held result cannot return.
          if (queuedIn === undefined) throw new Error('A stale return needs the held review’s queue')
          const result = yield* Effect.result(submit(journal, {
            read: project.read, ...line(stage), move: 'back',
            input: { _tag: 'Review', queuedIn, facts: facts(project, stage, 'Breaks') },
          }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) })))
          expect(Result.isFailure(result)).toBe(true)
          refused.add(4)
          break
        }
        default:
          throw new Error('Unknown human stage witness action: ' + step.action)
      }
      project = yield* readOpenProject(journal)
      expectConsistent(project)
    }
    const final = model(trace.states.at(-1)!)
    if (kind === 'success') {
      expect(held).toBe(true)
      expect(project.tasks.get(stage)?.phase._tag).toBe('Done')
      expect(final).toMatchObject({ phase: 'Done', ownerReviews: true, reviews: [{ byOwner: true, verdict: 'Holds' }] })
    }
    if (kind === 'fault') expect([...refused].sort()).toEqual([...final.refused].sort())
    if (kind === 'mutant') {
      // The mutant trace lands a non-owner review; the engine refuses it and keeps the wait.
      expect(mutantRefused).toBe(true)
      expect(final).toMatchObject({ phase: 'Done', reviews: [{ byOwner: false, verdict: 'Holds' }] })
      expect(project.tasks.get(stage)?.phase._tag).toBe('Reviewing')
    }
  })))))
