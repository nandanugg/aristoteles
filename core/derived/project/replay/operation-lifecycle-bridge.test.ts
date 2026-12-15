// Bridge for the registered `operationLifecycle` model check: an attempt owns its
// operations (NotStarted -> Running -> Succeeded | Failed), a retry names its failed
// predecessor, and a crashed attempt's Running operation is settled by the next attempt's
// Working.next finding (while a fresh report without a finding is refused).
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { assignTaskReview } from '../../../actions/task-review.ts'
import {
  AttemptNumber, Evidence, Name, ReadPosition, StaffSessionKey, attemptToObserve, operationsToObserve, staffedIn,
  type LiveSession, type Of, type Operation, type Project, type StoredEvent, type Task,
} from '../../../schema/project.ts'
import { taskOperations } from '../operations.ts'
import {
  create, open, session, staff, staffInput, startFixtureSession, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import {
  activateTasks, artifactQuote, begin, commandOutcomes, reportReview, resultInput, reviewAs, send, taskKey, taskLine,
} from '../../../../src/store/task.probe.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'operationLifecycle'
const kinds = ['success', 'fault', 'mutant'] as const
const secondSessionKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const kindName = Name.make('Deploy')
const failureEvidence = Schema.decodeUnknownSync(Evidence)(artifactQuote)
const handleName = (id: number): Of<typeof Name> => Name.make('op-' + id)
const handleId = (name: Of<typeof Name>): number => {
  const match = /^op-(\d+)$/u.exec(String(name))
  if (!match) throw new Error('Unexpected operation handle: ' + String(name))
  return Number(match[1])
}

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

type ModelPhase = 'Sent' | 'Working' | 'Done'
type ModelOpStatus = 'NotStarted' | 'Running' | 'Succeeded' | 'Failed'
type ModelOp = {
  readonly kind: number
  readonly handle: number
  readonly attempt: number
  readonly status: ModelOpStatus
  readonly previous: number
  readonly settled: boolean
}
type ModelState = {
  readonly phase: ModelPhase
  readonly attempt: number
  readonly ops: readonly ModelOp[]
  readonly failed: boolean
  readonly crashed: boolean
  readonly found: boolean
  readonly refusedFresh: boolean
  readonly fresh: boolean
  readonly retried: boolean
}

const asPhase = (value: Plain | undefined): ModelPhase => {
  if (value === 'Sent' || value === 'Working' || value === 'Done') return value
  throw new Error('Unexpected operationLifecycle phase: ' + JSON.stringify(value))
}

const asOpStatus = (value: Plain | undefined): ModelOpStatus => {
  if (value === 'NotStarted' || value === 'Running' || value === 'Succeeded' || value === 'Failed') return value
  throw new Error('Unexpected operationLifecycle op status: ' + JSON.stringify(value))
}

const asBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in operationLifecycle state')
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  if (!Array.isArray(state.ops)) throw new Error('Expected ops list in operationLifecycle state')
  const ops = state.ops.map((item): ModelOp => {
    const entry = record(item)
    return {
      kind: integer(entry.kind),
      handle: integer(entry.handle),
      attempt: integer(entry.attempt),
      status: asOpStatus(entry.status),
      previous: integer(entry.previous),
      settled: asBool(entry.settled, 'op.settled'),
    }
  })
  return {
    phase: asPhase(state.phase),
    attempt: integer(state.attempt),
    ops,
    failed: asBool(state.failed, 'failed'),
    crashed: asBool(state.crashed, 'crashed'),
    found: asBool(state.found, 'found'),
    refusedFresh: asBool(state.refusedFresh, 'refusedFresh'),
    fresh: asBool(state.fresh, 'fresh'),
    retried: asBool(state.retried, 'retried'),
  }
}

const taskOf = (project: Project): Task => {
  const task = project.tasks.get(taskKey)
  if (!task) throw new Error('Missing task ' + String(taskKey))
  return task
}

const liveOf = (project: Project, key: Of<typeof StaffSessionKey>): LiveSession => {
  const found = project.sessions.get(key)
  if (found?._tag !== 'Live') throw new Error('Expected live session ' + String(key))
  return found
}

const projectOpsFromJournal = (
  task: Task, events: readonly StoredEvent[],
): readonly ModelOp[] => {
  const byHandle = new Map<number, ModelOp>()
  const order: number[] = []
  let attempt = 0
  for (const event of events) {
    if (event.line !== 'Task' || event.key !== taskKey) continue
    if (event.from === 'Sent' && event.move === 'next') attempt += 1
    if (event.from !== 'Working' || event.move !== 'track') continue
    const id = handleId(event.input.handle)
    const prior = byHandle.get(id)
    if (!prior) {
      order.push(id)
      byHandle.set(id, {
        kind: 1,
        handle: id,
        attempt,
        status: event.input.status._tag,
        previous: event.input.previous._tag === 'Present' ? handleId(event.input.previous.handle) : 0,
        settled: false,
      })
    } else {
      byHandle.set(id, { ...prior, status: event.input.status._tag })
    }
  }
  const doneFound = task.phase._tag === 'Done' && task.phase.result._tag === 'Attempt' &&
    task.phase.result.found._tag !== 'None' && operationsToObserve(task) === undefined
  const doneAttempt = task.phase._tag === 'Done' && task.phase.result._tag === 'Attempt'
    ? Number(task.phase.result.attempt.number) : 0
  return order.map((id) => {
    const op = byHandle.get(id)!
    const settled = doneFound && op.status === 'Running' && op.attempt < doneAttempt
    return { ...op, settled }
  })
}

const currentAttemptOf = (task: Task): number => {
  const { phase } = task
  if (phase._tag === 'Sent') return phase.lastAttempt._tag === 'Attempted' ? Number(phase.lastAttempt.number) : 0
  if (phase._tag === 'Working') return Number(phase.attempt.number)
  if (phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing' || phase._tag === 'Done')
    return phase.result._tag === 'Attempt' ? Number(phase.result.attempt.number) : 0
  throw new Error('Unexpected task phase: ' + phase._tag)
}

const observe = (project: Project, events: readonly StoredEvent[], refusedFresh: boolean): ModelState => {
  const task = taskOf(project)
  const phase: ModelPhase = task.phase._tag === 'Sent' ? 'Sent'
    : task.phase._tag === 'Working' ? 'Working'
      : task.phase._tag === 'Done' ? 'Done'
        : (() => { throw new Error('Unexpected projected task phase: ' + task.phase._tag) })()
  const ops = projectOpsFromJournal(task, events)
  const crashed = events.some((event) =>
    event.line === 'Task' && event.key === taskKey && event.from === 'Working' && event.move === 'restart')
  const found = task.phase._tag === 'Done' && task.phase.result._tag === 'Attempt' &&
    task.phase.result.found._tag !== 'None'
  return {
    phase,
    attempt: currentAttemptOf(task),
    ops,
    failed: ops.some((op) => op.status === 'Failed'),
    crashed,
    found,
    refusedFresh,
    fresh: false,
    retried: ops.some((op) => op.handle === 11),
  }
}

const trackOp = (
  journal: Parameters<typeof staffInput>[0],
  project: Project,
  active: LiveSession,
  input: Of<typeof Operation>,
) => staffInput(journal, { read: project.read, ...taskLine, move: 'track', input }, active)

const completeReview = (
  journal: Parameters<typeof staffInput>[0],
  ready: Project,
  active: LiveSession,
) => Effect.gen(function* () {
  const reviewing = yield* commandOutcomes(journal, ready.read)
  const assigned = yield* assignTaskReview(journal, reviewing.state, taskKey, liveOf(reviewing.state, active.key))
  const reviewed = yield* reportReview(
    journal, assigned.state, 'Holds', taskLine, reviewAs(assigned.state, taskLine, liveOf(assigned.state, active.key)),
  )
  return reviewed.state
})

test('operationLifecycle is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state)
    const live = yield* startFixtureSession(journal, started)
    let current: Project = (yield* send(journal, live.state.read)).state
    let activeKey: Of<typeof StaffSessionKey> = session.key
    let refusedFresh = false
    let mutantDriftCaught = false
    expectConsistent(current)

    const trace = fixture(kind)
    const initialEvents = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(observe(current, initialEvents, refusedFresh)).toEqual(readModelState(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = readModelState(step.state)
      switch (step.action) {
        case '':
          current = yield* readOpenProject(journal)
          break

        case 'begin': {
          const picked = yield* begin(journal, current.read)
          const tracked = yield* trackOp(journal, picked.state, liveOf(picked.state, activeKey), {
            kind: kindName, handle: handleName(10), status: { _tag: 'NotStarted' }, previous: { _tag: 'None' },
          })
          current = tracked.state
          expect(taskOperations(taskOf(current))).toMatchObject([
            { kind: kindName, handle: handleName(10), status: { _tag: 'NotStarted' }, previous: { _tag: 'None' } },
          ])
          break
        }

        case 'pickup': {
          const startedNext = yield* startSession(journal, current, {
            key: secondSessionKey, staff: staff.key, address: session.address, staffedIn: staffedIn(current),
          })
          activeKey = secondSessionKey
          const picked = yield* staffInput(
            journal,
            { read: startedNext.state.read, ...taskLine, move: 'next', input: {} },
            liveOf(startedNext.state, activeKey),
          )
          current = picked.state
          expect(operationsToObserve(taskOf(current))).toBe(AttemptNumber.make(1))
          expect(attemptToObserve(current, taskOf(current))).toBe(AttemptNumber.make(1))
          break
        }

        case 'markRunning': {
          const tracked = yield* trackOp(journal, current, liveOf(current, activeKey), {
            kind: kindName, handle: handleName(10), status: { _tag: 'Running' }, previous: { _tag: 'None' },
          })
          current = tracked.state
          break
        }

        case 'succeed': {
          const tracked = yield* trackOp(journal, current, liveOf(current, activeKey), {
            kind: kindName, handle: handleName(10), status: { _tag: 'Succeeded' }, previous: { _tag: 'None' },
          })
          current = tracked.state
          break
        }

        case 'failOperation': {
          const tracked = yield* trackOp(journal, current, liveOf(current, activeKey), {
            kind: kindName, handle: handleName(10),
            status: { _tag: 'Failed', evidence: [failureEvidence] },
            previous: { _tag: 'None' },
          })
          current = tracked.state
          break
        }

        case 'retry': {
          const modelRetry = expected.ops.find((op) => op.handle === 11)
          if (!modelRetry) throw new Error('Expected op 11 in retry step')
          const previous = modelRetry.previous === 0
            ? { _tag: 'None' as const }
            : { _tag: 'Present' as const, handle: handleName(modelRetry.previous) }
          const eventsBefore = yield* journal.eventsAfter(ReadPosition.make(0))
          const outcome = yield* Effect.result(trackOp(journal, current, liveOf(current, activeKey), {
            kind: kindName, handle: handleName(11), status: { _tag: 'NotStarted' }, previous,
          }))
          if (modelRetry.previous === 0) {
            expect(Result.isFailure(outcome)).toBe(true)
            if (Result.isFailure(outcome)) expect(outcome.failure.code).toBe('InvalidEvidence')
            current = yield* readOpenProject(journal)
            const eventsAfter = yield* journal.eventsAfter(ReadPosition.make(0))
            expect(eventsAfter.length).toBe(eventsBefore.length)
            expect(observe(current, eventsAfter, refusedFresh)).not.toEqual(expected)
            mutantDriftCaught = true
          } else {
            expect(Result.isSuccess(outcome)).toBe(true)
            if (Result.isSuccess(outcome)) current = outcome.success.state
          }
          break
        }

        case 'retryRun': {
          const tracked = yield* trackOp(journal, current, liveOf(current, activeKey), {
            kind: kindName, handle: handleName(11), status: { _tag: 'Running' }, previous: { _tag: 'None' },
          })
          current = tracked.state
          break
        }

        case 'retrySucceed': {
          const tracked = yield* trackOp(journal, current, liveOf(current, activeKey), {
            kind: kindName, handle: handleName(11), status: { _tag: 'Succeeded' }, previous: { _tag: 'None' },
          })
          current = tracked.state
          break
        }

        case 'crash': {
          const ended = yield* observeSession(journal, current, activeKey, 'Ended')
          current = ended.state
          const task = taskOf(current)
          expect(task.phase._tag).toBe('Sent')
          expect(operationsToObserve(task)).toBe(AttemptNumber.make(1))
          break
        }

        case 'reportFresh': {
          const attempt = currentAttemptOf(taskOf(current))
          const eventsBefore = yield* journal.eventsAfter(ReadPosition.make(0))
          const outcome = yield* Effect.result(
            staffInput(journal, resultInput(current.read, 7, attempt), liveOf(current, activeKey)),
          )
          expect(Result.isFailure(outcome)).toBe(true)
          if (Result.isFailure(outcome)) {
            expect(outcome.failure.code).toBe('InvalidEvidence')
            expect(outcome.failure.why).toContain('Report what attempt 1 found')
          }
          current = yield* readOpenProject(journal)
          const eventsAfter = yield* journal.eventsAfter(ReadPosition.make(0))
          expect(eventsAfter.length).toBe(eventsBefore.length)
          expect(taskOf(current).phase._tag).toBe('Working')
          refusedFresh = true
          break
        }

        case 'foundSettlesRunning': {
          const attempt = currentAttemptOf(taskOf(current))
          const active = liveOf(current, activeKey)
          const reported = yield* staffInput(journal, resultInput(current.read, 7, attempt, 'Partly'), active)
          expect(taskOf(reported.state).phase._tag).toBe('ReadyToReview')
          expect(operationsToObserve(taskOf(reported.state))).toBeUndefined()
          current = yield* completeReview(journal, reported.state, active)
          expect(taskOf(current).phase._tag).toBe('Done')
          expect(operationsToObserve(taskOf(current))).toBeUndefined()
          break
        }

        case 'finish': {
          const attempt = currentAttemptOf(taskOf(current))
          const active = liveOf(current, activeKey)
          const reported = yield* staffInput(journal, resultInput(current.read, 7, attempt), active)
          expect(taskOf(reported.state).phase._tag).toBe('ReadyToReview')
          current = yield* completeReview(journal, reported.state, active)
          expect(taskOf(current).phase._tag).toBe('Done')
          break
        }

        default:
          throw new Error('Unknown operationLifecycle action: ' + step.action)
      }

      expectConsistent(current)
      if (mutantDriftCaught) break
      const eventsNow = yield* journal.eventsAfter(ReadPosition.make(0))
      expect(observe(current, eventsNow, refusedFresh)).toEqual(expected)
    }

    const finalEvents = yield* journal.eventsAfter(ReadPosition.make(0))
    const finalState = observe(current, finalEvents, refusedFresh)
    if (kind === 'success') {
      expect(finalState.phase).toBe('Done')
      expect(finalState.ops).toMatchObject([{ handle: 10, attempt: 1, status: 'Succeeded', settled: false }])
    }
    if (kind === 'fault') {
      expect(finalState.phase).toBe('Done')
      expect(finalState.failed).toBe(true)
      expect(finalState.retried).toBe(true)
      expect(finalState.crashed).toBe(true)
      expect(finalState.refusedFresh).toBe(true)
      expect(finalState.found).toBe(true)
      expect(finalState.ops).toMatchObject([
        { handle: 10, attempt: 1, status: 'Failed', previous: 0, settled: false },
        { handle: 11, attempt: 1, status: 'Running', previous: 10, settled: true },
      ])
    }
    if (kind === 'mutant') {
      expect(mutantDriftCaught).toBe(true)
    }
  }))),
))
