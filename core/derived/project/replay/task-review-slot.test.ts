import { expect, test } from 'bun:test'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { staffSessionOperations } from '../../../../adapters/live/staff-session.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, pipeline, role, session, staff, staffInput, subscription, startFixtureSession, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, promptDirection, reportReview, resultInput, reviewAs, send } from '../../../../src/store/task.probe.ts'
import { observeSession } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, ReadPosition, StaffSessionKey, TaskKey, staffedIn, subagentCapacity,
  type LiveSession, type Project,
  Staff } from '../../../schema/project.ts'
import { picked } from './itf.probe.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'

const check = 'reviewSlot'
const kinds = ['success', 'fault', 'mutant'] as const
const workRole = role('maker')
const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [host.key] } })
const ownStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:own', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })
const queuedStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [workRole.key], subagents: { _tag: 'None' } })
const ownKey = StaffSessionKey.make('session:own')
const firstHost = { ...session, staff: hostStaff.key }
const ownSession = { ...session, key: ownKey, staff: ownStaff.key }
const lines = [1, 2, 3, 4].map((key) => ({ line: 'Task', key: TaskKey.make('task:slot-' + key) } as const))
const direction = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Write work', role: host.key, reviewer: workRole.key },
    { name: 'Write pipeline', role: host.key, reviewer: pipeline.key },
    { name: 'Pipeline work', role: pipeline.key, reviewer: pipeline.key },
  ]),
})
const fixture = (kind: typeof kinds[number]) => join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz')

test('review slot witnesses are registered and share a model revision', () => {
  expect(registeredChecks(resolve(import.meta.dir, '../../../..'))).toContain(check)
  expect(new Set(kinds.map((kind) => readTrace(fixture(kind), check, kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test('task review slots — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal, [workRole], hostStaff)
    const staffed = yield* acceptStaffing(journal, created.state, {
      staff: new Map([hostStaff, ownStaff, queuedStaff].map((staff) => [staff.key, staff])), subscriptions: new Map([[subscription.key, subscription]]),
    })
    const active = yield* activateTasks(journal, staffed, direction)
    const started = yield* startWork(journal, active)
    const live = yield* startFixtureSession(journal, started.state)
    let state = (yield* startSession(journal, live.state, {
      key: ownKey, staff: ownStaff.key, address: session.address, staffedIn: staffedIn(live.state),
    })).state
    let hostSession: LiveSession = firstHost
    // The second review is a direct part, so it forms its own guidance group apart from the
    // root review; the model's two host slots then map to two independent dispatches.
    const orderParent = TaskKey.make('task:slot-parent')
    const { key: ignored, ...parentDraft } = draftFor(state, orderParent, host, workRole)
    state = (yield* ownerInput(journal, { read: state.read, line: 'Task', key: orderParent, move: 'open', input: {
      ...parentDraft, _tag: 'Partition',
      partition: { why: 'Separate the work by meaning.', reviewFit: 'One review fits the part.',
        parts: [{ task: lines[1]!.key, name: 'Slot part', summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: parentDraft.reviewer,
        labels: [], artifact: { _tag: 'None' as const }, stage: parentDraft.stage,
          order: { _tag: 'Independent' }, why: 'This part fits one attempt.' }] },
    } })).state
    const opened = new Map<number, ReturnType<typeof reviewAs>>()
    const operations = staffSessionOperations(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      stop: () => Effect.void,
      launch: () => Effect.succeed(session.address._tag === 'Pane' ? session.address : null),
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: (live, _staff, taskKey, child) => Effect.sync(() => {
        if (child._tag !== 'Review') return
        opened.set(lines.findIndex(({ key }) => taskKey === key) + 1, { _tag: 'Review', session: live, line: 'Task', key: taskKey, queuedIn: child.queuedIn })
      }),
    })
    for (const [i, line] of lines.slice(0, 3).entries()) {
      if (i !== 1) {
        const sent = yield* send(journal, state.read, line.key, host, i === 2 ? pipeline : workRole)
        state = sent.state
      }
      const working = (yield* staffInput(journal, { read: state.read, ...line, move: 'next', input: {} }, hostSession)).state
      const result = yield* staffInput(journal, { ...resultInput(working.read), ...line }, hostSession)
      state = (yield* recordTaskCommands(journal, line.key, result.state.read, [])).state
    }
    const busy = lines[3]!
    const sent = yield* send(journal, state.read, busy.key, pipeline)
    state = (yield* operations.child(ownKey, busy.key, 'Work', staffedIn(sent.state))).state

    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const startedTasks: number[] = []
    let oldHost: ReturnType<typeof reviewAs> | undefined
    let stoppedMutant = false
    const compare = (expected: ReturnType<typeof readTrace>['states'][number]['state'], project: Project) => {
      if (!Array.isArray(expected.queue) || !Array.isArray(expected.busy)) throw new Error('Missing modeled review slots')
      const queue = new Map(expected.queue.map((value) => [integer(record(value).id), record(value).review]))
      expect(startedTasks).toEqual(expected.started as number[])
      for (const [index, line] of lines.slice(0, 3).entries()) {
        const modeled = queue.get(index + 1)
        const phase = project.tasks.get(line.key)?.phase
        if (modeled === undefined) expect(phase?._tag).toBe('Done')
        else if (modeled === 'Waiting') expect(phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
        else {
          if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
          expect(project.sessions.get(phase.assignment.actor.key)?.staff)
            .toBe(record(modeled).value === 0 ? hostStaff.key : ownStaff.key)
        }
      }
      const occupied = [hostStaff, ownStaff].map((by, i) =>
        Number(subagentCapacity(project, by).usedSubagents) < (by.subagents._tag === 'Present' ? Number(by.subagents.count) : 0) ? null : [0, 2][i])
        .filter((by) => by !== null)
      expect(occupied).toEqual(expected.busy as number[])
    }
    const trace = readTrace(fixture(kind), check, kind)
    compare(trace.states[0]!.state, state)
    for (const [i, step] of trace.states.slice(1).entries()) {
      const previous = trace.states[i]!.state
      const before = state
      switch (step.action) {
        case '': break
        case 'freeOwn':
          state = (yield* staffInput(journal, { ...resultInput(state.read), ...busy }, ownSession)).state
          break
        case 'editOlder':
          if (startedTasks.length === 0) {
            // An interrupted assignment touches the older task after the newer one, preserving its entry event.
            const oldest = lines[0]!
            const assigned = yield* operations.child(hostSession.key, oldest.key, 'Review', staffedIn(state))
            const retired = yield* observeSession(journal, assigned.state, hostSession.key, 'Ended')
            hostSession = { ...firstHost, key: StaffSessionKey.make('session:review-replacement') }
            state = (yield* startSession(journal, retired.state, {
              key: hostSession.key, staff: hostStaff.key, address: session.address, staffedIn: staffedIn(retired.state),
            })).state
            expect(state.tasks.get(oldest.key)!.changedIn).toBeGreaterThan(state.tasks.get(lines[1]!.key)!.changedIn)
            opened.delete(1)
          }
          break
        case 'assignReview': {
          const key = integer(record(picked(step.picks.subject)!).id)
          const live = key === 3 ? ownSession : hostSession
          const result = yield* Effect.result(operations.child(live.key, lines[key - 1]!.key, 'Review', staffedIn(state)))
          if (Result.isSuccess(result)) {
            state = result.success.state
            const auth = opened.get(key)
            expect(auth?.queuedIn).toEqual(reviewAs(state, lines[key - 1]!, live).queuedIn)
            startedTasks.push(key)
          } else {
            // A busy staff is NoCapacity; a hosted review that is not next in the shared queue is WrongMove.
            expect(['NoCapacity', 'WrongMove']).toContain(result.failure.code)
            expect(yield* journal.eventsAfter(before.read)).toEqual([])
            stoppedMutant = kind === 'mutant' && JSON.stringify(step.state.started) !== JSON.stringify(previous.started)
          }
          break
        }
        case 'finish': {
          const key = integer(record(picked(step.picks.subject)!).id)
          const childRun = integer(picked(step.picks.childRun))
          const current = opened.get(key)!
          const actor = key === 3 || childRun === key ? current
            : oldHost ?? { ...current, queuedIn: EventNumber.make(1) }
          const result = yield* Effect.result(reportReview(journal, state, 'Holds', lines[key - 1]!, actor))
          if (Result.isSuccess(result)) {
            state = result.success.state
            if (key !== 3) oldHost = current
          } else {
            expect(result.failure.code).toBe('RetiredSession')
            expect(yield* journal.eventsAfter(before.read)).toEqual([])
          }
          break
        }
        default: throw new Error('Unknown review slot action: ' + step.action)
      }
      const feed = yield* projectEvents(journal, page.current()?.read ?? ReadPosition.make(0))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => feed.json())))).toEqual(state)
      compare(stoppedMutant ? previous : step.state, state)
      if (stoppedMutant) break
    }
    expect(stoppedMutant).toBe(kind === 'mutant')
  }))),
))
