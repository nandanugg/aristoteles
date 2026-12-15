// Bridge for the registered `stopIntentEnded` model check: re-stopping an already-ended
// child does not fail; the survived run record is removed once, reconciliation still
// reaches the stop-intent step to recover the assignment, and a second restart is a
// harmless no-op. The mutant removes `stopIdempotent` so re-stopping an ended pane fails
// reconciliation before unlinking the record or reaching the intent loop; the real
// `stopBootstrap` and `projectRuns` reconciler succeed, unlink the record once, and clear
// the stop intent with one live replacement child, catching that drift.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap, stopBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns, readProjectRun } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, begin, commandOutcomes, promptDirection, resultInput, send, taskKey } from '../../../../src/store/task.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { EventNumber, Staff, StaffSessionKey, TaskKey, staffedIn, type Of, type Project } from '../../../schema/project.ts'
import { nameOfDatabase, runArea, stopArea, type Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'stopIntentEnded'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })

const StopIntentSchema = Schema.Struct({
  session: Schema.TaggedStruct('Session', { key: StaffSessionKey }),
  queuedIn: EventNumber,
  line: Schema.TaggedStruct('Task', { key: TaskKey }),
})
const encodeStopIntent = Schema.encodeSync(StopIntentSchema)

const intentKey = 'e'.repeat(32)

const readBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in stopIntentEnded state')
}

type ModelState = {
  readonly record: boolean
  readonly removed: number
  readonly intent: boolean
  readonly failed: boolean
  readonly reachedIntent: boolean
  readonly reconciled: boolean
  readonly restarts: number
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => ({
  record: readBool(state.record, 'record'),
  removed: integer(state.removed),
  intent: readBool(state.intent, 'intent'),
  failed: readBool(state.failed, 'failed'),
  reachedIntent: readBool(state.reachedIntent, 'reachedIntent'),
  reconciled: readBool(state.reconciled, 'reconciled'),
  restarts: integer(state.restarts),
})

const runKeysIn = (area: string): readonly string[] => {
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    return key === undefined ? [] : [key]
  })
}

const stopKeysIn = (area: string): readonly string[] => {
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^stop-([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    return key === undefined ? [] : [key]
  })
}

const writeStopIntentFile = (area: string, key: string, queuedIn: Of<typeof EventNumber>): void => {
  mkdirSync(area, { mode: 0o700, recursive: true })
  const target = join(area, 'stop-' + key + '.json')
  const pending = target + '.tmp'
  writeFileSync(
    pending,
    JSON.stringify(encodeStopIntent({
      session: { _tag: 'Session', key: session.key },
      queuedIn,
      line: { _tag: 'Task', key: taskKey },
    })),
    { mode: 0o600 },
  )
  renameSync(pending, target)
}

const untilEnded = (dir: string, key: string) => Effect.gen(function* () {
  for (let index = 0; index < 80 && observeBootstrap(dir, key) !== 'ended'; index++)
    yield* Effect.promise(() => Bun.sleep(25))
  expect(observeBootstrap(dir, key)).toBe('ended')
})

const waitingReview = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  let state: Project = yield* activateTasks(journal, staffed, promptDirection)
  state = (yield* send(journal, state.read)).state
  state = (yield* begin(journal, state.read)).state
  state = (yield* staffInput(journal, resultInput(state.read, 7, 1))).state
  state = (yield* commandOutcomes(journal, state.read)).state
  return state
})

test('stopIntentEnded witness fixtures share one registered model revision', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const name = nameOfDatabase(journal.database)
    const runsDir = runArea(directory, name)
    const stopsDir = stopArea(directory, name)
    const killBootstrap = () =>
      Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(directory), 'kill-server'])

    const waiting = yield* waitingReview(journal)
    try {
      // Launch the real review child through the shipped staff-session adapter so the
      // journal assignment, run record and live tmux pane all come from production code.
      const launched = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief)
        .sessions.child(session.key, taskKey, 'Review', staffedIn(waiting))
      const initialProject = launched.state
      expectConsistent(initialProject)

      const initialTask = initialProject.tasks.get(taskKey)
      if (!initialTask || initialTask.phase._tag !== 'Reviewing' || initialTask.phase.assignment._tag !== 'Assigned')
        throw new Error('Expected the assigned task review after launching the child')
      const initialPhase = initialTask.phase
      const initialQueuedIn = initialPhase.assignment.queuedIn
      const baseline = initialProject.read

      const initialRunKeys = runKeysIn(runsDir)
      expect(initialRunKeys).toHaveLength(1)
      const initialRunKey = initialRunKeys[0]!
      const initialRecordPath = join(runsDir, initialRunKey + '.json')
      expect(observeBootstrap(directory, initialRunKey)).toBe('live')
      expect(readProjectRun(directory, name, initialRunKey)).toMatchObject({
        _tag: 'Review',
        session: { _tag: 'Session', key: session.key },
        queuedIn: initialQueuedIn,
        line: { _tag: 'Task', key: taskKey },
      })

      // Crash-after-stop initial state: the acceptance wrote its durable stop intent and
      // confirmed the child's stop, then died before unlinking the run record or clearing
      // the stop intent.
      writeStopIntentFile(stopsDir, intentKey, initialQueuedIn)
      stopBootstrap(directory, initialRunKey)
      yield* untilEnded(directory, initialRunKey)
      expect(existsSync(initialRecordPath)).toBe(true)
      expect(stopKeysIn(stopsDir)).toEqual([intentKey])

      let removed = 0
      let failed = false
      let reconciled = false
      let restarts = 0
      let replacementRunKey: string | null = null
      let mutantDriftCaught = false

      const observe = (): Effect.Effect<ModelState, unknown> => Effect.gen(function* () {
        const project = yield* readOpenProject(journal)
        expectConsistent(project)
        const task = project.tasks.get(taskKey)
        if (!task || task.phase._tag !== 'Reviewing' || task.phase.assignment._tag !== 'Assigned')
          throw new Error('Expected task review to stay Reviewing/Assigned')

        const hasRecord = existsSync(initialRecordPath)
        const remainingStops = stopKeysIn(stopsDir)
        const hasIntent = remainingStops.length > 0
        const replacementLive = replacementRunKey !== null &&
          runKeysIn(runsDir).includes(replacementRunKey) &&
          observeBootstrap(directory, replacementRunKey) === 'live'

        return {
          record: hasRecord,
          removed,
          intent: hasIntent,
          failed,
          reachedIntent: reconciled && !remainingStops.includes(intentKey) && replacementLive,
          reconciled,
          restarts,
        }
      })

      const trace = fixture(kind)
      expect(yield* observe()).toEqual(readModelState(trace.states[0]!.state))

      for (const [index, step] of trace.states.slice(1).entries()) {
        const expected = readModelState(step.state)
        switch (step.action) {
          case '': {
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            break
          }
          case 'reStop': {
            expect(existsSync(initialRecordPath)).toBe(true)
            expect(observeBootstrap(directory, initialRunKey)).toBe('ended')
            expect(stopKeysIn(stopsDir)).toEqual([intentKey])
            // Direct check of the `stopIdempotent` guard on the already-ended pane.
            expect(() => stopBootstrap(directory, initialRunKey)).not.toThrow()

            const hadRecord = existsSync(initialRecordPath)
            const outcome = yield* Effect.result(
              projectRuns(directory, journal, {}, undefined, withStaffBrief).review,
            )
            if (hadRecord && !existsSync(initialRecordPath)) removed += 1
            failed = Result.isFailure(outcome)
            reconciled = Result.isSuccess(outcome)

            expect(Result.isSuccess(outcome)).toBe(true)
            expect(existsSync(initialRecordPath)).toBe(false)
            expect(stopKeysIn(stopsDir)).toEqual([])

            const activeRuns = runKeysIn(runsDir)
            expect(activeRuns).toHaveLength(1)
            replacementRunKey = activeRuns[0]!
            expect(replacementRunKey).not.toBe(initialRunKey)
            expect(observeBootstrap(directory, replacementRunKey)).toBe('live')
            expect(readProjectRun(directory, name, replacementRunKey)).toMatchObject({
              _tag: 'Review',
              session: { _tag: 'Session', key: session.key },
              queuedIn: initialQueuedIn,
              line: { _tag: 'Task', key: taskKey },
            })

            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            const afterProject = yield* readOpenProject(journal)
            expect(afterProject.tasks.get(taskKey)?.phase).toEqual(initialPhase)

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected).toEqual({
                record: true,
                removed: 0,
                intent: true,
                failed: true,
                reachedIntent: false,
                reconciled: false,
                restarts: 0,
              })
              expect(actual).toEqual({
                record: false,
                removed: 1,
                intent: false,
                failed: false,
                reachedIntent: true,
                reconciled: true,
                restarts: 0,
              })
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          case 'restartAgain': {
            const hadRecord = existsSync(initialRecordPath)
            const outcome = yield* Effect.result(
              projectRuns(directory, journal, {}, undefined, withStaffBrief).review,
            )
            if (hadRecord && !existsSync(initialRecordPath)) removed += 1
            failed = Result.isFailure(outcome)
            reconciled = reconciled && Result.isSuccess(outcome)
            restarts += 1

            expect(Result.isSuccess(outcome)).toBe(true)
            expect(existsSync(initialRecordPath)).toBe(false)
            expect(stopKeysIn(stopsDir)).toEqual([])
            expect(replacementRunKey).not.toBeNull()
            expect(runKeysIn(runsDir)).toEqual([replacementRunKey!])
            expect(observeBootstrap(directory, replacementRunKey!)).toBe('live')
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            const afterProject = yield* readOpenProject(journal)
            expect(afterProject.tasks.get(taskKey)?.phase).toEqual(initialPhase)
            break
          }
          default:
            throw new Error('Unknown stopIntentEnded action: ' + step.action)
        }

        if (mutantDriftCaught) break
        const actual = yield* observe()
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
      }

      const finalState = yield* observe()
      expect(yield* journal.eventsAfter(baseline)).toEqual([])
      expect(existsSync(initialRecordPath)).toBe(false)
      expect(stopKeysIn(stopsDir)).toEqual([])
      expect(replacementRunKey).not.toBeNull()
      expect(runKeysIn(runsDir)).toEqual([replacementRunKey!])
      expect(observeBootstrap(directory, replacementRunKey!)).toBe('live')
      expect(finalState.record).toBe(false)
      expect(finalState.removed).toBe(1)
      expect(finalState.intent).toBe(false)
      expect(finalState.failed).toBe(false)
      expect(finalState.reachedIntent).toBe(true)
      expect(finalState.reconciled).toBe(true)

      if (kind === 'success') expect(finalState.restarts).toBe(0)
      if (kind === 'fault') expect(finalState.restarts).toBe(1)
      if (kind === 'mutant') expect(mutantDriftCaught).toBe(true)
    } finally {
      killBootstrap()
    }
  }))),
), 60_000)
