// Bridge for the registered `stopIntentLive` model check: a leftover acceptance stop
// intent whose assignment still has a live child starts no second child and is cleared;
// the assignment keeps its child, actor and basis. The mutant removes `liveIntentOnly`
// so reconciliation starts a second child beside the live one; the real `projectRuns`
// reconciler keeps the single live child and catches that drift.
import { expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns, readProjectRun } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, begin, commandOutcomes, promptDirection, resultInput, send, taskKey } from '../../../../src/store/task.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { EventNumber, Staff, StaffSessionKey, TaskKey, staffedIn, type Of, type Project } from '../../../schema/project.ts'
import { nameOfDatabase, runArea, stopArea, type Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'stopIntentLive'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })

const StopIntentSchema = Schema.Struct({
  session: Schema.TaggedStruct('Session', { key: StaffSessionKey }),
  queuedIn: EventNumber,
  line: Schema.TaggedStruct('Task', { key: TaskKey }),
})
const decodeStopIntent = Schema.decodeUnknownSync(StopIntentSchema, { onExcessProperty: 'error' })
const encodeStopIntent = Schema.encodeSync(StopIntentSchema)

type IntentId = 1 | 2
const intentKeys: Readonly<Record<IntentId, string>> = {
  1: 'a'.repeat(32),
  2: 'b'.repeat(32),
}

const toIntentId = (value: Plain | null | undefined): IntentId => {
  const id = integer(value)
  if (id === 1 || id === 2) return id
  throw new Error('Unexpected stopIntentLive intent id: ' + String(id))
}

const readBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in stopIntentLive state')
}

type ModelAssignment = {
  readonly actor: number
  readonly queuedIn: number
  readonly basis: number
}

type ModelChild = {
  readonly key: number
  readonly session: number
  readonly queuedIn: number
  readonly ended: boolean
}

type ModelIntent = {
  readonly key: number
  readonly session: number
  readonly queuedIn: number
}

type ModelState = {
  readonly assignment: ModelAssignment
  readonly children: readonly ModelChild[]
  readonly intents: readonly ModelIntent[]
  readonly interrupted: boolean
  readonly duplicated: boolean
  readonly reconciled: boolean
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  const assignment = record(state.assignment!)
  if (!Array.isArray(state.children)) throw new Error('Expected children set in stopIntentLive state')
  if (!Array.isArray(state.intents)) throw new Error('Expected intents set in stopIntentLive state')
  const children = state.children
    .map((entry) => {
      const child = record(entry)
      return {
        key: integer(child.key),
        session: integer(child.session),
        queuedIn: integer(child.queuedIn),
        ended: readBool(child.ended, 'child.ended'),
      }
    })
    .sort((left, right) => left.key - right.key)
  const intents = state.intents
    .map((entry) => {
      const intent = record(entry)
      return {
        key: integer(intent.key),
        session: integer(intent.session),
        queuedIn: integer(intent.queuedIn),
      }
    })
    .sort((left, right) => left.key - right.key)
  return {
    assignment: {
      actor: integer(assignment.actor),
      queuedIn: integer(assignment.queuedIn),
      basis: integer(assignment.basis),
    },
    children,
    intents,
    interrupted: readBool(state.interrupted, 'interrupted'),
    duplicated: readBool(state.duplicated, 'duplicated'),
    reconciled: readBool(state.reconciled, 'reconciled'),
  }
}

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

test('stopIntentLive witness fixtures share one registered model revision', () => {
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
      const initialDirectionNumber = initialTask.direction.number
      const initialBasis = JSON.stringify(initialPhase.basis)
      const baseline = initialProject.read

      const initialRunKeys = runKeysIn(runsDir)
      expect(initialRunKeys).toHaveLength(1)
      const initialRunKey = initialRunKeys[0]!
      expect(observeBootstrap(directory, initialRunKey)).toBe('live')
      const initialRun = readProjectRun(directory, name, initialRunKey)
      expect(initialRun).toMatchObject({
        _tag: 'Review',
        session: { _tag: 'Session', key: session.key },
        queuedIn: initialQueuedIn,
        line: { _tag: 'Task', key: taskKey },
      })

      let duplicated = false
      let reconciled = false
      let mutantDriftCaught = false

      const observe = (): Effect.Effect<ModelState, unknown> => Effect.gen(function* () {
        const project = yield* readOpenProject(journal)
        expectConsistent(project)
        const task = project.tasks.get(taskKey)
        if (!task || task.phase._tag !== 'Reviewing' || task.phase.assignment._tag !== 'Assigned')
          throw new Error('Expected task review to stay Reviewing/Assigned')

        const assignment: ModelAssignment = {
          actor: task.phase.assignment.actor.key === session.key ? 1 : -1,
          queuedIn: task.phase.assignment.queuedIn === initialQueuedIn ? 10 : -1,
          basis: task.direction.number === initialDirectionNumber &&
            JSON.stringify(task.phase.basis) === initialBasis ? 7 : -1,
        }

        let extraChildId = 9
        const children: ModelChild[] = runKeysIn(runsDir)
          .map((key) => {
            const run = readProjectRun(directory, name, key)
            if (run._tag !== 'Review' || run.line._tag !== 'Task' || run.line.key !== taskKey)
              throw new Error('Unexpected run record in stopIntentLive bridge: ' + key)
            const modelKey = key === initialRunKey ? 1 : extraChildId++
            return {
              key: modelKey,
              session: run.session.key === session.key ? 1 : -1,
              queuedIn: run.queuedIn === initialQueuedIn ? 10 : -1,
              ended: observeBootstrap(directory, key) !== 'live',
            }
          })
          .sort((left, right) => left.key - right.key)

        const intents: ModelIntent[] = stopKeysIn(stopsDir)
          .map((key) => {
            const parsed = decodeStopIntent(JSON.parse(readFileSync(join(stopsDir, 'stop-' + key + '.json'), 'utf8')))
            const modelKey = key === intentKeys[1] ? 1 : key === intentKeys[2] ? 2 : -1
            return {
              key: modelKey,
              session: parsed.session.key === session.key ? 1 : -1,
              queuedIn: parsed.queuedIn === initialQueuedIn ? 10 : -1,
            }
          })
          .sort((left, right) => left.key - right.key)

        return {
          assignment,
          children,
          intents,
          interrupted: intents.length > 0,
          duplicated,
          reconciled,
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
          case 'writeStop': {
            // Acceptance wrote the durable stop intent, then died before stopping the child.
            writeStopIntentFile(stopsDir, intentKeys[1], initialQueuedIn)
            expect(observeBootstrap(directory, initialRunKey)).toBe('live')
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            break
          }
          case 'duplicateStop': {
            // A retrying process writes a duplicate stop intent for the same assignment.
            writeStopIntentFile(stopsDir, intentKeys[2], initialQueuedIn)
            duplicated = true
            expect(observeBootstrap(directory, initialRunKey)).toBe('live')
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            break
          }
          case 'reconcile': {
            const pickedIntent = picked(step.picks.intent)
            if (pickedIntent === null) throw new Error('Missing intent pick on stopIntentLive reconcile step')
            const pickedId = toIntentId(record(pickedIntent).key)
            const targetKey = intentKeys[pickedId]
            // The model reconciles one intent per step; when a duplicate sibling sits beside
            // the picked intent, make the unpicked sibling momentarily unreadable so this
            // pass exercises the real reconciler on the picked intent without losing the
            // sibling before its own step.
            const deferredPaths = stopKeysIn(stopsDir)
              .filter((key) => key !== targetKey)
              .map((key) => join(stopsDir, 'stop-' + key + '.json'))
            try {
              for (const deferred of deferredPaths) chmodSync(deferred, 0o000)
              yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            } finally {
              for (const deferred of deferredPaths) {
                if (existsSync(deferred)) chmodSync(deferred, 0o600)
              }
            }
            reconciled = true

            // Reconciliation never mutates the journal or replaces the live child.
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            const afterProject = yield* readOpenProject(journal)
            expect(afterProject.tasks.get(taskKey)?.phase).toEqual(initialPhase)
            expect(runKeysIn(runsDir)).toEqual([initialRunKey])
            expect(observeBootstrap(directory, initialRunKey)).toBe('live')

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected.children).toHaveLength(2)
              expect(expected.children.map(({ key }) => key)).toEqual([1, 9])
              expect(actual.children).toEqual([{ key: 1, session: 1, queuedIn: 10, ended: false }])
              expect(actual.intents).toEqual([])
              expect(actual.interrupted).toBe(false)
              expect(actual.assignment).toEqual(expected.assignment)
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          default:
            throw new Error('Unknown stopIntentLive action: ' + step.action)
        }

        if (mutantDriftCaught) break
        const actual = yield* observe()
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
      }

      const finalState = yield* observe()
      expect(yield* journal.eventsAfter(baseline)).toEqual([])
      expect(runKeysIn(runsDir)).toEqual([initialRunKey])
      expect(observeBootstrap(directory, initialRunKey)).toBe('live')
      expect(finalState.assignment).toEqual({ actor: 1, queuedIn: 10, basis: 7 })
      expect(finalState.children).toEqual([{ key: 1, session: 1, queuedIn: 10, ended: false }])
      expect(finalState.intents).toEqual([])
      expect(finalState.interrupted).toBe(false)
      expect(finalState.reconciled).toBe(true)

      if (kind === 'success') expect(finalState.duplicated).toBe(false)
      if (kind === 'fault') expect(finalState.duplicated).toBe(true)
      if (kind === 'mutant') expect(mutantDriftCaught).toBe(true)
    } finally {
      for (const key of stopKeysIn(stopsDir)) {
        const stopPath = join(stopsDir, 'stop-' + key + '.json')
        if (existsSync(stopPath)) chmodSync(stopPath, 0o600)
      }
      killBootstrap()
    }
  }))),
), 60_000)
