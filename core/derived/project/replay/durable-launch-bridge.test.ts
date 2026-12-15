// Bridge for the registered `durableLaunch` model check: a review child's run record is
// written before the assignment append. A crash between them leaves either a live orphan
// child with a Waiting assignment or a committed Assigned review with no child. On restart
// the orphan is stopped while the review stays Waiting, and the next poll gives the
// committed assignment without a child exactly one live child. The mutant removes
// `launchMatchesAssignment` so restart or poll duplicates the child; the real `projectRuns`
// reconciler enforces one child per committed assignment and catches that drift.
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap, spawnProjectRun } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns, readProjectRun } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import { guideText } from '../../../../guides/registry.ts'
import { create, open, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, begin, commandOutcomes, promptDirection, resultInput, send, taskKey } from '../../../../src/store/task.probe.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { EventNumber, Staff, StaffSessionKey, TaskKey, staffedIn, type Of, type Project } from '../../../schema/project.ts'
import { LaunchVerifier, digest, nameOfDatabase, runArea, type Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'durableLaunch'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })

const ReviewRunSchema = Schema.TaggedStruct('Review', {
  session: Schema.TaggedStruct('Session', { key: StaffSessionKey }),
  verifier: LaunchVerifier,
  queuedIn: EventNumber,
  line: Schema.TaggedStruct('Task', { key: TaskKey }),
})
const encodeReviewRun = Schema.encodeSync(ReviewRunSchema)

type ModelAssignment = 'Waiting' | 'Assigned'

type ModelState = {
  readonly assignment: ModelAssignment
  readonly children: number
  readonly launches: number
  readonly stops: number
  readonly orphanCrash: boolean
  readonly lostLaunch: boolean
  readonly reconciled: boolean
  readonly recovered: boolean
}

const readAssignment = (value: Plain | undefined): ModelAssignment => {
  if (value === 'Waiting' || value === 'Assigned') return value
  throw new Error('Unexpected durableLaunch assignment: ' + JSON.stringify(value))
}

const readBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in durableLaunch state')
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => ({
  assignment: readAssignment(state.assignment),
  children: integer(state.children),
  launches: integer(state.launches),
  stops: integer(state.stops),
  orphanCrash: readBool(state.orphanCrash, 'orphanCrash'),
  lostLaunch: readBool(state.lostLaunch, 'lostLaunch'),
  reconciled: readBool(state.reconciled, 'reconciled'),
  recovered: readBool(state.recovered, 'recovered'),
})

const runKeysIn = (area: string): readonly string[] => {
  if (!existsSync(area)) return []
  return readdirSync(area).flatMap((entry) => {
    const key = /^([a-f0-9]{32})\.json$/u.exec(entry)?.[1]
    return key === undefined ? [] : [key]
  })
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

const spawnOrphanReviewChild = (
  directory: string, area: string, key: string, queuedIn: Of<typeof EventNumber>,
): void => {
  const token = 'run.' + key + '.' + '8'.repeat(64)
  const verifier = LaunchVerifier.make(digest(token))
  mkdirSync(area, { mode: 0o700, recursive: true })
  writeFileSync(
    join(area, key + '.json'),
    JSON.stringify(encodeReviewRun({
      _tag: 'Review',
      session: { _tag: 'Session', key: session.key },
      verifier,
      queuedIn,
      line: { _tag: 'Task', key: taskKey },
    })),
    { flag: 'wx', mode: 0o600 },
  )
  spawnProjectRun(directory, key, shellStaff, token, withStaffBrief(guideText('pointer/ReviewWait'), shellStaff))
}

test('durableLaunch witness fixtures share one registered model revision', () => {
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
    const killBootstrap = () =>
      Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(directory), 'kill-server'])

    const initialProject = yield* waitingReview(journal)
    expectConsistent(initialProject)
    const initialTask = initialProject.tasks.get(taskKey)
    if (!initialTask || initialTask.phase._tag !== 'Reviewing' || initialTask.phase.assignment._tag !== 'Waiting')
      throw new Error('Expected a Waiting task review at durableLaunch init')
    const initialQueuedIn = initialTask.phase.assignment.queuedIn

    const seenLaunchKeys = new Set<string>()
    const everLiveKeys = new Set<string>()
    let orphanRunKey: string | null = null
    let orphanCrash = false
    let lostLaunch = false
    let reconciled = false
    let recovered = false
    let mutantDriftCaught = false

    const observe = (): Effect.Effect<ModelState, unknown> => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      expectConsistent(project)
      const task = project.tasks.get(taskKey)
      if (!task || task.phase._tag !== 'Reviewing')
        throw new Error('Expected task to stay in Reviewing phase')
      expect(task.phase.assignment.queuedIn).toBe(initialQueuedIn)
      if (task.phase.assignment._tag === 'Assigned')
        expect(task.phase.assignment.actor.key).toBe(session.key)

      const keys = runKeysIn(runsDir)
      let liveChildren = 0
      for (const key of keys) {
        const run = readProjectRun(directory, name, key)
        if (run._tag !== 'Review' || run.line._tag !== 'Task' || run.line.key !== taskKey)
          throw new Error('Unexpected run record in durableLaunch bridge: ' + key)
        expect(run.session.key).toBe(session.key)
        expect(run.queuedIn).toBe(initialQueuedIn)
        seenLaunchKeys.add(key)
        if (observeBootstrap(directory, key) === 'live') {
          liveChildren += 1
          everLiveKeys.add(key)
        }
      }

      let stoppedChildren = 0
      for (const key of everLiveKeys) {
        if (observeBootstrap(directory, key) !== 'live' && !keys.includes(key))
          stoppedChildren += 1
      }

      return {
        assignment: task.phase.assignment._tag,
        children: liveChildren,
        launches: seenLaunchKeys.size,
        stops: stoppedChildren,
        orphanCrash,
        lostLaunch,
        reconciled,
        recovered,
      }
    })

    try {
      const trace = fixture(kind)
      expect(runKeysIn(runsDir)).toEqual([])
      expect(yield* observe()).toEqual(readModelState(trace.states[0]!.state))

      for (const [index, step] of trace.states.slice(1).entries()) {
        const expected = readModelState(step.state)
        switch (step.action) {
          case '': {
            break
          }
          case 'launch': {
            const current = yield* readOpenProject(journal)
            const committed = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief)
              .sessions.child(session.key, taskKey, 'Review', staffedIn(current))
            expectConsistent(committed.state)
            const keys = runKeysIn(runsDir)
            expect(keys).toHaveLength(1)
            expect(observeBootstrap(directory, keys[0]!)).toBe('live')
            break
          }
          case 'launchThenDie': {
            // The run record is written and the child starts, then the process dies before
            // the assignment append commits.
            const before = (yield* readOpenProject(journal)).read
            orphanRunKey = '4'.repeat(32)
            spawnOrphanReviewChild(directory, runsDir, orphanRunKey, initialQueuedIn)
            expect(readProjectRun(directory, name, orphanRunKey)).toMatchObject({
              _tag: 'Review',
              session: { _tag: 'Session', key: session.key },
              queuedIn: initialQueuedIn,
              line: { _tag: 'Task', key: taskKey },
            })
            expect(observeBootstrap(directory, orphanRunKey)).toBe('live')
            expect(yield* journal.eventsAfter(before)).toEqual([])
            orphanCrash = true
            break
          }
          case 'restart': {
            if (orphanRunKey === null) throw new Error('Expected an orphan launch before restart')
            const before = (yield* readOpenProject(journal)).read
            yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            // Reconciliation stops the orphan child, removes its run record, appends nothing,
            // and leaves the review Waiting.
            expect(observeBootstrap(directory, orphanRunKey)).not.toBe('live')
            expect(existsSync(join(runsDir, orphanRunKey + '.json'))).toBe(false)
            expect(runKeysIn(runsDir)).toEqual([])
            expect(yield* journal.eventsAfter(before)).toEqual([])
            reconciled = true

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected.children).toBe(2)
              expect(expected.launches).toBe(2)
              expect(actual.children).toBe(0)
              expect(actual.stops).toBe(1)
              expect(actual.assignment).toBe('Waiting')
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          case 'assignThenDie': {
            // The assignment append commits and the process dies before launching a child.
            const current = yield* readOpenProject(journal)
            const assigned = yield* startChild(journal, current, taskKey, session, 'Review')
            expectConsistent(assigned.state)
            const phase = assigned.state.tasks.get(taskKey)?.phase
            expect(phase).toMatchObject({
              _tag: 'Reviewing',
              assignment: { _tag: 'Assigned', queuedIn: initialQueuedIn, actor: { key: session.key } },
            })
            expect(runKeysIn(runsDir)).toEqual([])
            seenLaunchKeys.clear()
            lostLaunch = true
            break
          }
          case 'poll': {
            const before = (yield* readOpenProject(journal)).read
            yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            // The poll recovers the stranded Assigned review with one live child and keeps
            // the committed assignment whole without appending any journal event.
            const keysAfterFirstPoll = runKeysIn(runsDir)
            expect(keysAfterFirstPoll).toHaveLength(1)
            expect(observeBootstrap(directory, keysAfterFirstPoll[0]!)).toBe('live')
            expect(yield* journal.eventsAfter(before)).toEqual([])

            // A second poll observes the live child and starts no duplicate.
            yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            expect(runKeysIn(runsDir)).toEqual(keysAfterFirstPoll)
            expect(observeBootstrap(directory, keysAfterFirstPoll[0]!)).toBe('live')
            expect(yield* journal.eventsAfter(before)).toEqual([])
            recovered = true

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected.children).toBe(2)
              expect(expected.launches).toBe(2)
              expect(actual.assignment).toBe('Assigned')
              expect(actual.children).toBe(1)
              expect(actual.launches).toBe(1)
              expect(actual.recovered).toBe(true)
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          default:
            throw new Error('Unknown durableLaunch action: ' + step.action)
        }

        if (mutantDriftCaught) break
        const actual = yield* observe()
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
      }

      const finalState = yield* observe()
      expect(finalState.assignment).toBe('Assigned')
      expect(finalState.children).toBe(1)
      expect(finalState.launches).toBe(1)

      if (kind === 'success') {
        expect(finalState.stops).toBe(0)
        expect(finalState.orphanCrash).toBe(false)
        expect(finalState.lostLaunch).toBe(false)
        expect(finalState.reconciled).toBe(false)
        expect(finalState.recovered).toBe(false)
      }
      if (kind === 'fault') {
        expect(finalState.stops).toBe(1)
        expect(finalState.orphanCrash).toBe(true)
        expect(finalState.lostLaunch).toBe(true)
        expect(finalState.reconciled).toBe(true)
        expect(finalState.recovered).toBe(true)
      }
      if (kind === 'mutant') expect(mutantDriftCaught).toBe(true)
    } finally {
      killBootstrap()
    }
  }))),
), 60_000)
