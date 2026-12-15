// Bridge for the registered `acceptanceGroupStop` model check: a stopped child that served
// a review cohort releases every member to Waiting at the group's oldest entry exactly once;
// on restart after a crash before the append, exactly one replacement child serves the
// cohort head, no member stays Assigned under the stopped credential, and a crash after the
// append leaves only a stale intent to clear. The mutant removes `cohortOnce` so restart
// opens a replacement child per cohort member (`[1, 2, 3]`); the real `projectRuns`
// reconciler opens exactly one live child bound to the cohort head (`[1]`), catching the
// drift.
import { expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Exit, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { projectRuns, readProjectRun } from '../../../../adapters/live/project-runs.ts'
import { withStaffBrief } from '../../../../adapters/words/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection } from '../../../../src/store/task.probe.ts'
import { previewProjectMoves } from '../../../actions/project.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, ReadPosition, Staff, StaffSessionKey, Submission, TaskKey, staffedIn,
  type Of, type Project,
} from '../../../schema/project.ts'
import { journalGuidance, nameOfDatabase, runArea, stopArea, type Journal } from '../../../services/project.ts'
import { hostTaskGroups, reviewCohort } from '../../../state/host-review.ts'
import { fold } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'acceptanceGroupStop'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const groupParent = TaskKey.make('task:group-parent')
const groupHead = TaskKey.make('task:group-first')
const groupSecond = TaskKey.make('task:group-second')
const groupThird = TaskKey.make('task:group-third')

type MemberId = 1 | 2 | 3

const keyById: Readonly<Record<MemberId, Of<typeof TaskKey>>> = {
  1: groupHead,
  2: groupSecond,
  3: groupThird,
}

const idByKey = new Map<Of<typeof TaskKey>, MemberId>([
  [groupHead, 1],
  [groupSecond, 2],
  [groupThird, 3],
])

const idOfTask = (key: Of<typeof TaskKey>): MemberId => {
  const id = idByKey.get(key)
  if (id === undefined) throw new Error('Unexpected cohort task key: ' + key)
  return id
}

const StopIntentSchema = Schema.Struct({
  session: Schema.TaggedStruct('Session', { key: StaffSessionKey }),
  queuedIn: EventNumber,
  line: Schema.TaggedStruct('Task', { key: TaskKey }),
})
const decodeStopIntent = Schema.decodeUnknownSync(StopIntentSchema, { onExcessProperty: 'error' })

type MemberPhase =
  | { readonly tag: 'Assigned'; readonly value: number }
  | { readonly tag: 'Waiting'; readonly value: number }

type ModelChild = {
  readonly head: number
  readonly live: boolean
}

type ModelState = {
  readonly members: Readonly<Record<MemberId, MemberPhase>>
  readonly children: readonly ModelChild[]
  readonly intent: boolean
  readonly released: readonly number[]
  readonly replacements: readonly number[]
  readonly crashed: boolean
  readonly appended: boolean
  readonly replaced: boolean
}

const readBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in acceptanceGroupStop state')
}

const readPhase = (value: Plain | undefined, id: MemberId): MemberPhase => {
  if (value === undefined) throw new Error('Missing member phase for ' + id)
  const row = record(value)
  if (row.tag === 'Assigned' || row.tag === 'Waiting') {
    return { tag: row.tag, value: integer(row.value) }
  }
  throw new Error('Unexpected acceptanceGroupStop phase for ' + id + ': ' + String(row.tag))
}

const sortChildren = (children: readonly ModelChild[]): readonly ModelChild[] =>
  [...children].sort((left, right) => left.head - right.head || Number(left.live) - Number(right.live))

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  const rawMembers = state.members
  if (!(rawMembers instanceof Map)) throw new Error('Expected members map in acceptanceGroupStop state')
  if (!Array.isArray(state.children)) throw new Error('Expected children set in acceptanceGroupStop state')
  if (!Array.isArray(state.released)) throw new Error('Expected released list in acceptanceGroupStop state')
  if (!Array.isArray(state.replacements)) throw new Error('Expected replacements list in acceptanceGroupStop state')
  const children = sortChildren(state.children.map((entry) => {
    const child = record(entry)
    return { head: integer(child.head), live: readBool(child.live, 'child.live') }
  }))
  return {
    members: {
      1: readPhase(rawMembers.get(1), 1),
      2: readPhase(rawMembers.get(2), 2),
      3: readPhase(rawMembers.get(3), 3),
    },
    children,
    intent: readBool(state.intent, 'intent'),
    released: state.released.map(integer),
    replacements: state.replacements.map(integer),
    crashed: readBool(state.crashed, 'crashed'),
    appended: readBool(state.appended, 'appended'),
    replaced: readBool(state.replaced, 'replaced'),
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

const untilEnded = (dir: string, key: string) => Effect.gen(function* () {
  for (let index = 0; index < 80 && observeBootstrap(dir, key) !== 'ended'; index++)
    yield* Effect.promise(() => Bun.sleep(25))
  expect(observeBootstrap(dir, key)).toBe('ended')
})

const waitingCohort = (journal: Journal) => Effect.gen(function* () {
  const hostStaff = Schema.decodeUnknownSync(Staff)({
    ...staff,
    roles: [host.key],
    subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
    launch: 'sh -c "sleep 90"',
  })
  const makerStaff = Schema.decodeUnknownSync(Staff)({
    ...staff,
    key: 'staff:queue',
    roles: [maker.key],
    subagents: { _tag: 'None' },
  })
  const pipelineStaff = Schema.decodeUnknownSync(Staff)({
    ...staff,
    key: 'staff:pipeline',
    roles: [pipeline.key],
    subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
  })
  const opened = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[hostStaff.key, hostStaff], [makerStaff.key, makerStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const selected = Schema.decodeUnknownSync(Direction)({
    ...promptDirection,
    ...stagesAndRelations(promptDirection, [{ name: 'Write', role: host.key, reviewer: maker.key }]),
  })
  let state: Project = yield* activateTasks(journal, staffed, selected)
  const { key: parent, ...draft } = draftFor(state, groupParent, host, maker)
  const parts = [groupHead, groupSecond, groupThird].map((task) => ({
    task,
    name: String(task),
    summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
    brief: 'Complete the part.',
    reviewer: maker.key,
    labels: [],
    artifact: { _tag: 'None' as const },
    stage: 'Write',
    order: { _tag: 'Independent' as const },
    why: 'This part runs beside its siblings under the parent’s contract.',
  }))
  state = (yield* ownerInput(journal, {
    read: state.read,
    line: 'Task',
    key: parent,
    move: 'open',
    input: {
      _tag: 'Partition',
      ...draft,
      partition: {
        why: 'Run the independent parts together.',
        reviewFit: 'The handoff fits one review.',
        parts,
      },
    },
  })).state
  for (const key of [groupHead, groupSecond, groupThird]) {
    state = (yield* staffInput(journal, { read: state.read, line: 'Task', key, move: 'next', input: {} }, session)).state
    state = (yield* staffInput(journal, {
      read: state.read,
      line: 'Task',
      key,
      move: 'next',
      input: {
        attempt: 1,
        answer: 'Checked result',
        files: [{
          path: key + '.txt',
          image: { _tag: 'Present' as const, contents: '7' },
          changed: [{ first: 1, last: 1 }],
        }],
      },
    }, session)).state
    state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  }
  return state
})

test('acceptanceGroupStop witness fixtures share one registered model revision', () => {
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

    const waiting = yield* waitingCohort(journal)
    try {
      // Launch the cohort's single fresh review child through the shipped staff-session
      // adapter so the journal assignment, run record and live tmux pane come from
      // production code.
      const launched = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief)
        .sessions.child(session.key, groupHead, 'Review', staffedIn(waiting))
      let current = launched.state
      expectConsistent(current)

      const headPhase = current.tasks.get(groupHead)?.phase
      if (headPhase?._tag !== 'Reviewing' || headPhase.assignment._tag !== 'Assigned')
        throw new Error('Expected the assigned cohort review after launching the child')
      const groupPlace = headPhase.assignment.queuedIn
      const baseline = current.read

      expect(reviewCohort(current, groupHead).map(({ key }) => key)).toEqual([groupHead, groupSecond, groupThird])
      const initialRunKeys = runKeysIn(runsDir)
      expect(initialRunKeys).toHaveLength(1)
      const initialRunKey = initialRunKeys[0]!
      expect(observeBootstrap(directory, initialRunKey)).toBe('live')
      expect(readProjectRun(directory, name, initialRunKey)).toMatchObject({
        _tag: 'Review',
        session: { _tag: 'Session', key: session.key },
        queuedIn: groupPlace,
        line: { _tag: 'Task', key: groupHead },
      })
      expect(stopKeysIn(stopsDir)).toEqual([])

      let crashed = false
      let mutantDriftCaught = false

      const modelEntry = (entry: Of<typeof EventNumber>): number =>
        entry === groupPlace ? 10 : Number(entry) > Number(groupPlace) ? 11 : -1

      const memberPhaseOf = (project: Project, id: MemberId): MemberPhase => {
        const phase = project.tasks.get(keyById[id])?.phase
        if (phase?._tag !== 'Reviewing')
          throw new Error('Expected cohort member ' + id + ' to stay Reviewing, got ' + String(phase?._tag))
        return phase.assignment._tag === 'Assigned'
          ? { tag: 'Assigned', value: modelEntry(phase.assignment.queuedIn) }
          : { tag: 'Waiting', value: modelEntry(phase.assignment.queuedIn) }
      }

      const observe = (): Effect.Effect<ModelState, unknown> => Effect.gen(function* () {
        const project = yield* readOpenProject(journal)
        expectConsistent(project)
        const sinceBaseline = yield* journal.eventsAfter(baseline)
        const released = sinceBaseline
          .filter((event) => event.line === 'Task' && event.from === 'Reviewing' && event.move === 'release')
          .map((event) => idOfTask(event.key))
        const activeRuns = runKeysIn(runsDir).map((key) => {
          const run = readProjectRun(directory, name, key)
          if (run._tag !== 'Review' || run.line._tag !== 'Task')
            throw new Error('Unexpected run record in acceptanceGroupStop bridge: ' + key)
          return { key, head: idOfTask(run.line.key), live: observeBootstrap(directory, key) === 'live' }
        })
        const children: readonly ModelChild[] = activeRuns.length > 0
          ? sortChildren(activeRuns.map(({ head, live }) => ({ head, live })))
          : [{ head: 1, live: observeBootstrap(directory, initialRunKey) === 'live' }]
        const replacements = activeRuns
          .filter(({ key }) => key !== initialRunKey)
          .map(({ head }) => head)
          .sort((left, right) => left - right)
        return {
          members: {
            1: memberPhaseOf(project, 1),
            2: memberPhaseOf(project, 2),
            3: memberPhaseOf(project, 3),
          },
          children,
          intent: stopKeysIn(stopsDir).length > 0,
          released,
          replacements,
          crashed,
          appended: released.length > 0,
          replaced: replacements.length > 0,
        }
      })

      const trace = fixture(kind)
      expect(yield* observe()).toEqual(readModelState(trace.states[0]!.state))

      for (const [index, step] of trace.states.slice(1).entries()) {
        const expected = readModelState(step.state)
        switch (step.action) {
          case '': {
            current = yield* readOpenProject(journal)
            break
          }
          case 'stopChild': {
            // Drive the shipped `commitSubmission` stop-intent and child-retire flow on the
            // real previewed cohort release, then simulate a process crash right after the
            // stop lands and before the journal append.
            const runs = projectRuns(directory, journal, {}, undefined, withStaffBrief)
            const preview = previewProjectMoves(
              journal,
              { _tag: 'Human' },
              current.read,
              () => Result.succeed([{
                line: 'Session' as const,
                key: session.key,
                from: 'Live' as const,
                move: 'next' as const,
                input: { observed: { _tag: 'Ended' as const, usage: { _tag: 'NotReported' as const } } },
              }]),
            )
            const placeholderRequest = Schema.decodeUnknownSync(Submission)({
              read: current.read,
              line: 'Project',
              move: 'next',
              input: { files: [] },
            })
            const crash = Effect.die(new Error('simulated crash after stopping cohort child'))
            const exit = yield* Effect.exit(
              runs.commitSubmission(placeholderRequest, { _tag: 'Human' }, crash, preview),
            )
            expect(Exit.isFailure(exit)).toBe(true)

            yield* untilEnded(directory, initialRunKey)
            crashed = true

            // Planned stops collapsed the 3-member cohort release into one durable stop intent
            // and retired the group's single child; nothing was appended to the journal.
            expect(runKeysIn(runsDir)).toEqual([])
            const intents = stopKeysIn(stopsDir)
            expect(intents).toHaveLength(1)
            const storedIntent = decodeStopIntent(
              JSON.parse(readFileSync(join(stopsDir, 'stop-' + intents[0]! + '.json'), 'utf8')),
            )
            expect(storedIntent).toEqual({
              session: { _tag: 'Session', key: session.key },
              queuedIn: groupPlace,
              line: { _tag: 'Task', key: groupHead },
            })
            expect(yield* journal.eventsAfter(baseline)).toEqual([])
            current = yield* readOpenProject(journal)
            break
          }
          case 'releaseGroup': {
            // The append lands before the crash: ending the serving session releases every
            // cohort member once at the group's oldest entry in a single transaction, while
            // the stop intent survives on disk until the restart clears it.
            const committed = yield* observeSession(journal, current, session.key, 'Ended')
            const releaseKeys = committed.following
              .filter((event) => event.line === 'Task' && event.from === 'Reviewing' && event.move === 'release')
              .map(({ key }) => key)
            expect(releaseKeys).toEqual([groupHead, groupSecond, groupThird])
            expect(new Set(releaseKeys).size).toBe(3)

            // Every member waits at the group's oldest entry, and the fold refuses any
            // partial cut that releases fewer than all three cohort members.
            const groups = hostTaskGroups(committed.state)
            expect(groups).toHaveLength(1)
            expect(groups[0]?.position).toBe(groupPlace)
            expect(groups[0]?.head.key).toBe(groupHead)
            expect(groups[0]?.members.map(({ key }) => key)).toEqual([groupHead, groupSecond, groupThird])

            const allEvents = yield* journal.eventsAfter(ReadPosition.make(0))
            const endedIndex = allEvents.findIndex(({ number }) => number === committed.event.number)
            const snapshot = journalGuidance(journal).snapshot()
            expect(Result.isFailure(fold(allEvents.slice(0, endedIndex + 1), null, snapshot))).toBe(true)
            expect(Result.isFailure(fold(allEvents.slice(0, endedIndex + 2), null, snapshot))).toBe(true)
            expect(Result.isFailure(fold(allEvents.slice(0, endedIndex + 3), null, snapshot))).toBe(true)
            expect(Result.getOrThrow(fold(allEvents, null, snapshot))).toEqual(committed.state)

            expect(runKeysIn(runsDir)).toEqual([])
            expect(stopKeysIn(stopsDir)).toHaveLength(1)
            current = committed.state
            break
          }
          case 'clearStale': {
            // Restart after the append: the cohort assignment is already Waiting, so the
            // reconciler clears the stale stop intent without launching any child or
            // appending a second release.
            const before = yield* readOpenProject(journal)
            const dispatched = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            expect(dispatched).toBeNull()
            crashed = false
            current = yield* readOpenProject(journal)

            expect(stopKeysIn(stopsDir)).toEqual([])
            expect(runKeysIn(runsDir)).toEqual([])
            expect(current.read).toBe(before.read)
            expect(yield* journal.eventsAfter(before.read)).toEqual([])
            break
          }
          case 'replace': {
            // Restart before the append: the cohort is still Assigned under the live session
            // with no running child, so the reconciler clears the stop intent and opens
            // exactly one fresh replacement child bound to the cohort head.
            const dispatched = yield* projectRuns(directory, journal, {}, undefined, withStaffBrief).review
            expect(dispatched).toBeNull()
            crashed = false
            current = yield* readOpenProject(journal)

            expect(stopKeysIn(stopsDir)).toEqual([])
            const activeRuns = runKeysIn(runsDir)
            expect(activeRuns).toHaveLength(1)
            const replacementKey = activeRuns[0]!
            expect(replacementKey).not.toBe(initialRunKey)
            expect(observeBootstrap(directory, replacementKey)).toBe('live')
            expect(readProjectRun(directory, name, replacementKey)).toMatchObject({
              _tag: 'Review',
              session: { _tag: 'Session', key: session.key },
              queuedIn: groupPlace,
              line: { _tag: 'Task', key: groupHead },
            })
            expect(yield* journal.eventsAfter(baseline)).toEqual([])

            if (kind === 'mutant') {
              const actual = yield* observe()
              expect(expected.replacements).toEqual([1, 2, 3])
              expect(expected.children).toEqual([
                { head: 1, live: true },
                { head: 2, live: true },
                { head: 3, live: true },
              ])
              expect(actual.replacements).toEqual([1])
              expect(actual.children).toEqual([{ head: 1, live: true }])
              expect(actual.intent).toBe(false)
              expect(actual.crashed).toBe(false)
              expect(actual.replaced).toBe(true)
              expect(actual.appended).toBe(false)
              expect(actual.released).toEqual([])
              expect(actual.members).toEqual(expected.members)
              expect(actual).not.toEqual(expected)
              mutantDriftCaught = true
            }
            break
          }
          default:
            throw new Error('Unknown acceptanceGroupStop action: ' + step.action)
        }

        if (mutantDriftCaught) break
        const actual = yield* observe()
        expect({ step: index + 1, action: step.action, state: actual }).toEqual({
          step: index + 1, action: step.action, state: expected,
        })
      }

      const finalState = yield* observe()
      if (kind === 'success') {
        expect(finalState.appended).toBe(true)
        expect(finalState.crashed).toBe(false)
        expect(finalState.intent).toBe(false)
        expect(finalState.released).toEqual([1, 2, 3])
        expect(finalState.replacements).toEqual([])
        expect(finalState.members).toEqual({
          1: { tag: 'Waiting', value: 10 },
          2: { tag: 'Waiting', value: 10 },
          3: { tag: 'Waiting', value: 10 },
        })
      }
      if (kind === 'fault') {
        expect(finalState.replaced).toBe(true)
        expect(finalState.appended).toBe(false)
        expect(finalState.crashed).toBe(false)
        expect(finalState.intent).toBe(false)
        expect(finalState.replacements).toEqual([1])
        expect(finalState.children).toEqual([{ head: 1, live: true }])
        expect(finalState.members).toEqual({
          1: { tag: 'Assigned', value: 10 },
          2: { tag: 'Assigned', value: 10 },
          3: { tag: 'Assigned', value: 10 },
        })
      }
      if (kind === 'mutant') {
        expect(mutantDriftCaught).toBe(true)
      }
    } finally {
      killBootstrap()
    }
  }))),
), 60_000)
