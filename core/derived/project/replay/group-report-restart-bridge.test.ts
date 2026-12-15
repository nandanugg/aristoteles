// Bridge for the registered `groupReportRestart` model check: a grouped report is one
// append where every member's fact lands under that member, and a serving child dying
// mid-report leaves nothing filed and releases the whole group together at its place.
// The mutant removes `groupAtomicOnDeath` so death releases only `first` and strands
// `second` under the dead child; the real engine releases both atomically (and its fold
// refuses a half-released cut), catching the drift.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { reviewMembers } from '../../../../adapters/cli/project.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, ReadPosition, Staff, TaskKey, taskReviewCriteria,
  type LiveSession, type Of, type Project, type StoredEvent,
} from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { hostRunningGroups, hostTaskGroups, hostTaskQueue, nextHostReview } from '../../../state/host-review.ts'
import { fold } from '../../../state/project.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'groupReportRestart'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

type ReviewId = 1 | 2 | 3
type ReviewStatus = 'Waiting' | 'Running' | 'Reviewed'

type ModelState = {
  readonly queue: readonly number[]
  readonly review: Readonly<Record<ReviewId, ReviewStatus>>
  readonly facts: Readonly<Record<number, number>>
  readonly serving: boolean
  readonly reporting: boolean
  readonly dead: boolean
  readonly released: boolean
  readonly half: boolean
}

const isReviewStatus = (value: Plain | undefined): value is ReviewStatus =>
  value === 'Waiting' || value === 'Running' || value === 'Reviewed'

const readBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in groupReportRestart state')
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  if (!Array.isArray(state.queue)) throw new Error('Expected queue list in groupReportRestart state')
  const queue = state.queue.map((item) => integer(item))
  const rawReview = state.review
  if (!(rawReview instanceof Map)) throw new Error('Expected review map in groupReportRestart state')
  const statusOf = (id: ReviewId): ReviewStatus => {
    const value = rawReview.get(id)
    if (!isReviewStatus(value)) throw new Error('Unexpected review status for ' + id)
    return value
  }
  const rawFacts = state.facts
  if (!(rawFacts instanceof Map)) throw new Error('Expected facts map in groupReportRestart state')
  const facts: Record<number, number> = {}
  for (const [id, fact] of rawFacts.entries()) {
    facts[integer(id)] = integer(fact)
  }
  return {
    queue,
    review: { 1: statusOf(1), 2: statusOf(2), 3: statusOf(3) },
    facts,
    serving: readBool(state.serving, 'serving'),
    reporting: readBool(state.reporting, 'reporting'),
    dead: readBool(state.dead, 'dead'),
    released: readBool(state.released, 'released'),
    half: readBool(state.half, 'half'),
  }
}

const hostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
})
const queueStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
})
const pipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:pipeline', roles: [pipeline.key],
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
})
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({
    name: 'Stage ' + index, role: host.key, reviewer: maker.key,
  }))),
})

const parentKey = TaskKey.make('task:group-parent')
const firstKey = TaskKey.make('task:group-first')
const secondKey = TaskKey.make('task:group-second')
const pendingKey = TaskKey.make('task:group-pending')
const laterKey = TaskKey.make('task:group-later')

const keyById: Readonly<Record<ReviewId, Of<typeof TaskKey>>> = {
  1: firstKey,
  2: secondKey,
  3: laterKey,
}

const idByKey = new Map<Of<typeof TaskKey>, ReviewId>([
  [firstKey, 1],
  [secondKey, 2],
  [laterKey, 3],
])

const idByFile = new Map<string, ReviewId>([
  [firstKey + '.txt', 1],
  [secondKey + '.txt', 2],
  [laterKey + '.txt', 3],
])

const taskLineOf = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const partitionInput = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  return {
    ...draft,
    _tag: 'Partition' as const,
    partition: {
      why: 'Place the work with the staff who do it.',
      reviewFit: 'The result fits one review.',
      parts: parts.map((task) => ({
        task, name: task,
        summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
        brief: 'Complete the part.',
        reviewer: draft.reviewer,
        labels: [],
        artifact: { _tag: 'None' as const },
        stage: 'Stage 1',
        order: { _tag: 'Independent' as const },
        why: 'This part fits one attempt.',
      })),
    },
  }
}

const queueTask = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...taskLineOf(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, {
      read: state.read,
      ...taskLineOf(key),
      move: 'next',
      input: {
        attempt: 1,
        answer: 'Result',
        files: [{ path: key + '.txt', image: { _tag: 'Present' as const, contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      },
    }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const factsFor = (project: Project, key: Of<typeof TaskKey>) => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing task ' + key)
  const evidence = {
    source: { _tag: 'None' as const },
    observed: { _tag: 'Quote' as const, file: key + '.txt', lines: { first: 1, last: 1 }, text: '7' },
  } as const
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) =>
      criterion._tag === 'Rule'
        ? { _tag: 'Holds' as const, criterion, evidence }
        : criterion._tag === 'Standard'
          ? { _tag: 'Holds' as const, criterion, evidence }
          : { _tag: 'Holds' as const, criterion, evidence }),
    notes: [],
  }
}

const reviewStatusOf = (project: Project, key: Of<typeof TaskKey>): ReviewStatus => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing task ' + key)
  if (task.phase._tag === 'Done') return 'Reviewed'
  if (task.phase._tag === 'Reviewing') {
    return task.phase.assignment._tag === 'Assigned' ? 'Running' : 'Waiting'
  }
  throw new Error('Unexpected phase for ' + key + ': ' + task.phase._tag)
}

const filedFactsFrom = (events: readonly StoredEvent[]): Readonly<Record<number, number>> => {
  const facts: Record<number, number> = {}
  for (const event of events) {
    if (event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'next') continue
    const memberId = idByKey.get(event.key)
    if (memberId === undefined) throw new Error('Unexpected reviewed task key: ' + event.key)
    const citedIds = new Set<number>()
    for (const outcome of event.input.findings.outcomes) {
      if (outcome.evidence.observed._tag !== 'Quote')
        throw new Error('Expected quote evidence on filed fact for ' + event.key)
      const cited = idByFile.get(outcome.evidence.observed.file)
      if (cited === undefined) throw new Error('Unexpected cited file: ' + outcome.evidence.observed.file)
      citedIds.add(cited)
    }
    if (citedIds.size !== 1) throw new Error('Expected one cited member file for ' + event.key)
    facts[memberId] = [...citedIds][0]!
  }
  return facts
}

test('groupReportRestart witness fixtures share one registered model revision', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal, [maker], hostStaff)
    const staffed = yield* acceptStaffing(journal, created.state, {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    const started = yield* activateTasks(journal, staffed, staged)
    const live = started.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing bound host session')

    // Build the initial grouped review: first queues ahead of later, second arrives after
    // later and joins first's group at first's place, then one child opens the whole group.
    // A third Sent part keeps the parent in Split after first and second finish so the
    // unfiltered host queue holds only the three modeled reviews.
    let current = (yield* ownerInput(journal, {
      read: started.read, ...taskLineOf(parentKey), move: 'open',
      input: partitionInput([firstKey, secondKey, pendingKey], started, parentKey),
    })).state
    current = yield* queueTask(journal, current, firstKey, live)
    current = (yield* send(journal, current.read, laterKey, host, maker)).state
    current = yield* queueTask(journal, current, laterKey, live)
    current = yield* queueTask(journal, current, secondKey, live)

    const groupHeadPhase = current.tasks.get(firstKey)?.phase
    if (groupHeadPhase?._tag !== 'Reviewing' || groupHeadPhase.assignment._tag !== 'Waiting')
      throw new Error('Missing group head queue entry')
    const groupPlace = groupHeadPhase.assignment.queuedIn

    const dispatched = yield* startChild(journal, current, firstKey, live, 'Review')
    current = dispatched.state
    expectConsistent(current)
    const baseline = current.read

    const trace = fixture(kind)
    let reporting = false
    let pendingMembers: readonly { readonly task: Of<typeof TaskKey>; readonly findings: ReturnType<typeof factsFor> }[] | null = null
    let mutantDriftCaught = false

    const observe = (project: Project): Effect.Effect<ModelState, unknown> =>
      Effect.map(journal.eventsAfter(baseline), (sinceDispatch): ModelState => {
        const review: Readonly<Record<ReviewId, ReviewStatus>> = {
          1: reviewStatusOf(project, keyById[1]),
          2: reviewStatusOf(project, keyById[2]),
          3: reviewStatusOf(project, keyById[3]),
        }
        const queue = hostTaskQueue(project).map((task) => {
          const id = idByKey.get(task.key)
          if (id === undefined) throw new Error('Unexpected task in host queue: ' + task.key)
          return id
        })
        const sessionState = project.sessions.get(live.key)
        const dead = sessionState?._tag === 'Ended'
        const serving = sessionState?._tag === 'Live' && hostRunningGroups(project).some(({ head, members }) =>
          head.key === firstKey && members.map(({ key }) => key).join(',') === `${firstKey},${secondKey}`)
        const released = sinceDispatch.some((event) =>
          event.line === 'Task' && event.from === 'Reviewing' && event.move === 'release')
        const half = review[1] !== review[2] || (dead && (review[1] === 'Running' || review[2] === 'Running'))
        return {
          queue,
          review,
          facts: filedFactsFrom(sinceDispatch),
          serving,
          reporting,
          dead,
          released,
          half,
        }
      })

    expect(yield* observe(current)).toEqual(readModelState(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = readModelState(step.state)
      switch (step.action) {
        case '': {
          current = yield* readOpenProject(journal)
          break
        }
        case 'beginReport': {
          // The child prepares the group's one report through the CLI member decoder;
          // nothing is appended to the journal yet.
          const members = [
            { task: firstKey, findings: factsFor(current, firstKey) },
            { task: secondKey, findings: factsFor(current, secondKey) },
          ] as const
          const decoded = yield* reviewMembers(firstKey, { members })
          expect(decoded.map(({ task }) => task)).toEqual([firstKey, secondKey])
          expect(yield* journal.eventsAfter(baseline)).toEqual([])
          pendingMembers = members
          reporting = true
          break
        }
        case 'report': {
          if (!pendingMembers) throw new Error('Report without a prepared grouped payload')
          const actor = {
            _tag: 'Review' as const, session: live, ...taskLineOf(firstKey), queuedIn: groupPlace,
          }
          const committed = yield* submit(journal, {
            read: current.read, ...taskLineOf(firstKey), move: 'review', input: { members: pendingMembers },
          }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
          // One append files both members' facts in order.
          expect([committed.event, ...committed.following]
            .filter((event) => event.line === 'Task' && event.from === 'Reviewing' && event.move === 'next')
            .map(({ key }) => key)).toEqual([firstKey, secondKey])
          // A journal cut after only the head's report is refused by the fold.
          const allEvents = yield* journal.eventsAfter(ReadPosition.make(0))
          const headIndex = allEvents.findIndex(({ number }) => number === committed.event.number)
          expect(Result.isFailure(fold(allEvents.slice(0, headIndex + 1), null, journalGuidance(journal).snapshot())))
            .toBe(true)
          expect(Result.getOrThrow(fold(allEvents, null, journalGuidance(journal).snapshot()))).toEqual(committed.state)
          current = committed.state
          pendingMembers = null
          reporting = false
          break
        }
        case 'dieMidReport': {
          const committed = yield* observeSession(journal, current, live.key, 'Ended')
          // One transaction ends the session and releases every member of the group together.
          expect(committed.event).toMatchObject({
            line: 'Session', key: live.key, from: 'Live', move: 'next',
            input: { observed: { _tag: 'Ended' } },
          })
          const releaseKeys = committed.following
            .filter((event) => event.line === 'Task' && event.from === 'Reviewing' && event.move === 'release')
            .map(({ key }) => key)
          expect(releaseKeys).toEqual([firstKey, secondKey])
          expect(committed.following.some((event) =>
            event.line === 'Task' && event.from === 'Reviewing' &&
            (event.move === 'next' || event.move === 'back' || event.move === 'raise'))).toBe(false)

          // Both members keep the group's original queue place, ahead of the later review.
          const groups = hostTaskGroups(committed.state)
          expect(groups.map(({ members }) => members.map(({ key }) => key))).toEqual([[firstKey, secondKey], [laterKey]])
          expect(groups[0]?.position).toBe(groupPlace)
          expect(nextHostReview(committed.state)?.key).toBe(firstKey)
          for (const key of [firstKey, secondKey]) {
            expect(committed.state.tasks.get(key)?.phase).toMatchObject({
              _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: groupPlace },
            })
          }

          // The fold refuses both a cut with no releases and a mutant-like cut releasing
          // only `first` while leaving `second` running under the ended session.
          const allEvents = yield* journal.eventsAfter(ReadPosition.make(0))
          const endedIndex = allEvents.findIndex(({ number }) => number === committed.event.number)
          expect(Result.isFailure(fold(allEvents.slice(0, endedIndex + 1), null, journalGuidance(journal).snapshot())))
            .toBe(true)
          expect(Result.isFailure(fold(allEvents.slice(0, endedIndex + 2), null, journalGuidance(journal).snapshot())))
            .toBe(true)
          expect(Result.getOrThrow(fold(allEvents, null, journalGuidance(journal).snapshot()))).toEqual(committed.state)

          // The dead child's prepared grouped report is refused and appends nothing.
          if (pendingMembers) {
            const staleActor = {
              _tag: 'Review' as const, session: live, ...taskLineOf(firstKey), queuedIn: groupPlace,
            }
            const late = yield* Effect.result(submit(journal, {
              read: committed.state.read, ...taskLineOf(firstKey), move: 'review', input: { members: pendingMembers },
            }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(staleActor) })))
            expect(Result.isFailure(late)).toBe(true)
            expect(yield* journal.eventsAfter(committed.state.read)).toEqual([])
          }

          current = committed.state
          pendingMembers = null
          reporting = false

          if (kind === 'mutant') {
            const actual = yield* observe(current)
            expect(expected.half).toBe(true)
            expect(expected.queue).toEqual([1, 3])
            expect(expected.review).toEqual({ 1: 'Waiting', 2: 'Running', 3: 'Waiting' })
            expect(actual.half).toBe(false)
            expect(actual.queue).toEqual([1, 2, 3])
            expect(actual.review).toEqual({ 1: 'Waiting', 2: 'Waiting', 3: 'Waiting' })
            expect(actual.dead).toBe(true)
            expect(actual.released).toBe(true)
            expect(actual.facts).toEqual({})
            expect(actual).not.toEqual(expected)
            mutantDriftCaught = true
          }
          break
        }
        default:
          throw new Error('Unknown groupReportRestart action: ' + step.action)
      }

      expectConsistent(current)
      if (mutantDriftCaught) break
      expect(yield* observe(current)).toEqual(expected)
    }

    if (kind === 'success') {
      const finalState = yield* observe(current)
      expect(finalState.review).toEqual({ 1: 'Reviewed', 2: 'Reviewed', 3: 'Waiting' })
      expect(finalState.facts).toEqual({ 1: 1, 2: 2 })
      expect(finalState.queue).toEqual([3])
      expect(finalState.dead).toBe(false)
      expect(finalState.released).toBe(false)
      expect(finalState.half).toBe(false)
    }
    if (kind === 'fault') {
      const finalState = yield* observe(current)
      expect(finalState.review).toEqual({ 1: 'Waiting', 2: 'Waiting', 3: 'Waiting' })
      expect(finalState.facts).toEqual({})
      expect(finalState.queue).toEqual([1, 2, 3])
      expect(finalState.dead).toBe(true)
      expect(finalState.released).toBe(true)
      expect(finalState.half).toBe(false)
    }
    if (kind === 'mutant') {
      expect(mutantDriftCaught).toBe(true)
    }
  }))),
))
