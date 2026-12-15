// Bridge for registered model check `stopIntentStale`:
// A stale acceptance stop intent whose assignment is gone (released, replaced or complete)
// starts no child, releases nothing, keeps the task's current phase and is cleared on
// reconciliation. The mutant drops `assignmentMatches`, launching a child for the stale
// intent, appending a release and regressing the phase to the old entry; the real
// `projectRuns` reconciler only clears the stale intent, catching the drift.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import {
  create, open, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import {
  activateTasks, acceptDirection, begin, commandOutcomes, promptDirection, reportReview,
  resultInput, send, taskKey,
} from '../../../../src/store/task.probe.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, DirectionVersion, EventNumber, ProjectName, Staff, StaffSessionKey, TaskKey,
  acceptedVersion, type Of, type Project,
} from '../../../schema/project.ts'
import { nameOfDatabase, runArea, stopArea, type Journal } from '../../../services/project.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked, type Plain } from './itf.probe.ts'

const check = 'stopIntentStale'
const kinds = ['success', 'fault', 'mutant'] as const
const root = resolve(import.meta.dir, '../../../..')

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

type Gone = 'Released' | 'Replaced' | 'Complete'
type Phase = { readonly tag: 'Waiting'; readonly value: number } | 'Done'
type Child = {
  readonly key: number
  readonly session: number
  readonly queuedIn: number
  readonly ended: boolean
}
type Intent = {
  readonly key: number
  readonly session: number
  readonly queuedIn: number
}
type ModelState = {
  readonly gone: Gone
  readonly phase: Phase
  readonly children: readonly Child[]
  readonly intents: readonly Intent[]
  readonly released: readonly number[]
  readonly pending: boolean
  readonly reconciled: boolean
}

const isGone = (value: Plain | null | undefined): value is Gone =>
  value === 'Released' || value === 'Replaced' || value === 'Complete'

const readBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in stopIntentStale state')
}

const readPhase = (value: Plain | undefined): Phase => {
  if (value === 'Done') return 'Done'
  if (value !== undefined) {
    const row = record(value)
    if (row.tag === 'Waiting') return { tag: 'Waiting', value: integer(row.value) }
  }
  throw new Error('Unexpected stopIntentStale phase: ' + String(value))
}

const readChild = (value: Plain): Child => {
  const row = record(value)
  return {
    key: integer(row.key),
    session: integer(row.session),
    queuedIn: integer(row.queuedIn),
    ended: readBool(row.ended, 'child.ended'),
  }
}

const readIntent = (value: Plain): Intent => {
  const row = record(value)
  return {
    key: integer(row.key),
    session: integer(row.session),
    queuedIn: integer(row.queuedIn),
  }
}

const readModelState = (raw: Plain): ModelState => {
  const row = record(raw)
  const gone = row.gone
  if (!isGone(gone)) throw new Error('Unexpected stopIntentStale gone: ' + String(gone))
  if (!Array.isArray(row.children)) throw new Error('Expected children set in stopIntentStale state')
  if (!Array.isArray(row.intents)) throw new Error('Expected intents set in stopIntentStale state')
  if (!Array.isArray(row.released)) throw new Error('Expected released list in stopIntentStale state')
  return {
    gone,
    phase: readPhase(row.phase),
    children: row.children.map(readChild),
    intents: row.intents.map(readIntent),
    released: row.released.map(integer),
    pending: readBool(row.pending, 'pending'),
    reconciled: readBool(row.reconciled, 'reconciled'),
  }
}

const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })

const revisedDirection = (brief: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief })),
  })),
})

const v2 = revisedDirection('Use clearer wording.')
const v3 = revisedDirection('Use the clearest wording.')

const latestAccepted = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}

const StoredRunRecord = Schema.Struct({
  _tag: Schema.String,
  session: Schema.Struct({ _tag: Schema.Literal('Session'), key: StaffSessionKey }),
  queuedIn: Schema.optional(EventNumber),
})
const decodeRunRecord = Schema.decodeUnknownSync(StoredRunRecord)

const StoredStopIntent = Schema.Struct({
  session: Schema.Struct({ _tag: Schema.Literal('Session'), key: StaffSessionKey }),
  queuedIn: EventNumber,
  line: Schema.Struct({ _tag: Schema.Literal('Task'), key: TaskKey }),
})
const decodeStopIntent = Schema.decodeUnknownSync(StoredStopIntent)

const runRecords = (directory: string, name: Of<typeof ProjectName>) => {
  const area = runArea(directory, name)
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    if (key === undefined) return []
    return [{ key, record: decodeRunRecord(JSON.parse(readFileSync(join(area, entry), 'utf8'))) }]
  })
}

const stopIntents = (directory: string, name: Of<typeof ProjectName>) => {
  const area = stopArea(directory, name)
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^stop-([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    if (key === undefined) return []
    return [{ key, intent: decodeStopIntent(JSON.parse(readFileSync(join(area, entry), 'utf8'))) }]
  })
}

const staleIntentKey = 'c'.repeat(32)

const writeStaleStop = (
  directory: string, name: Of<typeof ProjectName>, queuedIn: Of<typeof EventNumber>,
) => {
  const area = stopArea(directory, name)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, 'stop-' + staleIntentKey + '.json'), JSON.stringify({
    session: { _tag: 'Session', key: session.key },
    queuedIn,
    line: { _tag: 'Task', key: taskKey },
  }))
}

const prepareInitial = (journal: Journal, directory: string, gone: Gone) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  let state = yield* activateTasks(journal, staffed, promptDirection)
  state = (yield* send(journal, state.read)).state
  state = (yield* begin(journal, state.read)).state
  state = (yield* staffInput(journal, resultInput(state.read, 7, 1))).state
  state = (yield* commandOutcomes(journal, state.read)).state
  state = (yield* startChild(journal, state, taskKey, session, 'Review')).state

  const firstAssigned = state.tasks.get(taskKey)?.phase
  if (firstAssigned?._tag !== 'Reviewing' || firstAssigned.assignment._tag !== 'Assigned')
    throw new Error('Expected initial assigned review')

  let staleQueuedIn = firstAssigned.assignment.queuedIn
  let currentQueuedIn: Of<typeof EventNumber> | undefined

  if (gone === 'Released') {
    // Finish the first review, open a v2 recheck and assign it, then let a superseding v3
    // acceptance release and recheck it so it waits again at its own newer entry.
    state = (yield* reportReview(journal, state, 'Holds')).state
    expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    state = yield* acceptDirection(journal, state, v2, latestAccepted(state))
    state = (yield* startChild(journal, state, taskKey, session, 'Review')).state
    const recheckAssigned = state.tasks.get(taskKey)?.phase
    if (recheckAssigned?._tag !== 'Reviewing' || recheckAssigned.assignment._tag !== 'Assigned')
      throw new Error('Expected assigned v2 recheck')
    staleQueuedIn = recheckAssigned.assignment.queuedIn
    state = yield* acceptDirection(journal, state, v3, latestAccepted(state))
    expect(state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', basis: { _tag: 'Recheck', direction: { value: v3 } },
    })
    state = (yield* recordTaskCommands(journal, taskKey, state.read, [])).state
    const waiting = state.tasks.get(taskKey)?.phase
    if (waiting?._tag !== 'Reviewing' || waiting.assignment._tag !== 'Waiting')
      throw new Error('Expected released recheck to wait at its newer entry')
    currentQueuedIn = waiting.assignment.queuedIn
    expect(Number(currentQueuedIn)).toBeGreaterThan(Number(staleQueuedIn))
  } else if (gone === 'Replaced') {
    // Return the first review as Breaks (keeping the executor in Working with review
    // feedback) and report the revised result so the old assignment is replaced by a newer
    // review waiting at a newer entry, while the session stays Live.
    state = (yield* reportReview(journal, state, 'Breaks')).state
    const returned = state.tasks.get(taskKey)?.phase
    if (returned?._tag !== 'Working') throw new Error('Expected returned task in Working')
    state = (yield* staffInput(journal, resultInput(state.read, 8, returned.attempt.number))).state
    state = (yield* commandOutcomes(journal, state.read)).state
    const waiting = state.tasks.get(taskKey)?.phase
    if (waiting?._tag !== 'Reviewing' || waiting.assignment._tag !== 'Waiting')
      throw new Error('Expected replaced review to wait at its newer entry')
    currentQueuedIn = waiting.assignment.queuedIn
    expect(Number(currentQueuedIn)).toBeGreaterThan(Number(staleQueuedIn))
  } else {
    state = (yield* reportReview(journal, state, 'Holds')).state
    expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
  }

  // The intent's session stays Live with a launchable staff record so only the
  // assignment-match guard stops reconciliation from spawning a child or releasing.
  expect(state.sessions.get(session.key)?._tag).toBe('Live')
  const name = nameOfDatabase(journal.database)
  writeStaleStop(directory, name, staleQueuedIn)
  return { state, name, staleQueuedIn, currentQueuedIn }
})

test('stopIntentStale is registered with one model revision across its witnesses', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds)
  test(`${check} witness — ${kind}`, () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const directory = dirname(dirname(path))
      const trace = fixture(kind)
      const initial = readModelState(trace.states[0]!.state)
      const pickedGone = picked(trace.states[0]!.picks.gone)
      expect(pickedGone).toBe(initial.gone)

      const journal = yield* open(path)
      const setup = yield* prepareInitial(journal, directory, initial.gone)
      let current = setup.state
      const baseline = current.read
      let reconciled = false
      let mutantDriftCaught = false

      const modelQueuedIn = (entry: Of<typeof EventNumber>): number => {
        if (entry === setup.staleQueuedIn) return 10
        if (setup.currentQueuedIn !== undefined && entry === setup.currentQueuedIn)
          return initial.gone === 'Released' ? 20 : 21
        return Number(entry)
      }

      const observe = (project: Project): Effect.Effect<ModelState, unknown> =>
        Effect.map(journal.eventsAfter(baseline), (sinceBaseline): ModelState => {
          const task = project.tasks.get(taskKey)
          if (!task) throw new Error('Missing tracked task')
          let phase: Phase
          if (task.phase._tag === 'Done') {
            phase = 'Done'
          } else if (task.phase._tag === 'Reviewing' && task.phase.assignment._tag === 'Waiting') {
            phase = { tag: 'Waiting', value: modelQueuedIn(task.phase.assignment.queuedIn) }
          } else {
            throw new Error('Unexpected task phase during reconciliation: ' + task.phase._tag)
          }
          const children: Child[] = runRecords(directory, setup.name).map(({ key, record: run }) => ({
            key: 9,
            session: run.session.key === session.key ? 1 : 0,
            queuedIn: run.queuedIn !== undefined ? modelQueuedIn(run.queuedIn) : 0,
            ended: observeBootstrap(directory, key) === 'ended',
          }))
          const intents: Intent[] = stopIntents(directory, setup.name).map(({ key, intent }) => ({
            key: key === staleIntentKey ? 1 : 0,
            session: intent.session.key === session.key ? 1 : 0,
            queuedIn: modelQueuedIn(intent.queuedIn),
          }))
          const released = sinceBaseline
            .filter((event) => event.line === 'Task' && event.from === 'Reviewing' && event.move === 'release')
            .map(() => 1)
          return {
            gone: initial.gone,
            phase,
            children,
            intents,
            released,
            pending: intents.length > 0,
            reconciled,
          }
        })

      try {
        expectConsistent(current)
        expect(yield* observe(current)).toEqual(initial)

        for (const step of trace.states.slice(1)) {
          const expected = readModelState(step.state)
          switch (step.action) {
            case '': {
              current = yield* readOpenProject(journal)
              break
            }
            case 'reconcile': {
              const rawPick = picked(step.picks.intent)
              if (rawPick === null) throw new Error('Expected intent pick on reconcile step')
              expect(readIntent(rawPick)).toEqual({ key: 1, session: 1, queuedIn: 10 })

              const before = yield* readOpenProject(journal)
              const dispatched = yield* projectRuns(directory, journal, undefined, undefined, withStaffBrief).review
              expect(dispatched).toBeNull()
              current = yield* readOpenProject(journal)
              reconciled = true

              // The real reconciler clears the stale intent, launches no child, appends no
              // release or other event, and leaves the task's current phase untouched.
              expect(stopIntents(directory, setup.name)).toEqual([])
              expect(runRecords(directory, setup.name)).toEqual([])
              expect(yield* journal.eventsAfter(baseline)).toEqual([])
              expect(current.tasks.get(taskKey)?.phase).toEqual(before.tasks.get(taskKey)?.phase)
              expect(current.read).toBe(before.read)

              if (kind === 'mutant') {
                const actual = yield* observe(current)
                expect(expected.children).toEqual([{ key: 9, session: 1, queuedIn: 10, ended: false }])
                expect(expected.released).toEqual([1])
                expect(expected.phase).toEqual({ tag: 'Waiting', value: 10 })
                expect(actual.children).toEqual([])
                expect(actual.released).toEqual([])
                expect(actual.phase).toEqual(initial.phase)
                expect(actual.intents).toEqual([])
                expect(actual.pending).toBe(false)
                expect(actual.reconciled).toBe(true)
                expect(actual).not.toEqual(expected)
                mutantDriftCaught = true
              }
              break
            }
            default:
              throw new Error('Unknown stopIntentStale action: ' + step.action)
          }

          expectConsistent(current)
          if (mutantDriftCaught) break
          expect(yield* observe(current)).toEqual(expected)
        }

        if (kind === 'mutant') {
          expect(mutantDriftCaught).toBe(true)
        } else {
          const final = readModelState(trace.states.at(-1)!.state)
          expect(final.reconciled).toBe(true)
          expect(final.pending).toBe(false)
          expect(final.intents).toEqual([])
          expect(final.children).toEqual([])
          expect(final.released).toEqual([])
          expect(final.phase).toEqual(initial.phase)
          expect(yield* observe(current)).toEqual(final)
        }
      } finally {
        if (runRecords(directory, setup.name).length > 0) {
          Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(directory), 'kill-server'])
        }
      }
    })))), 30_000)
