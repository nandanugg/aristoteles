import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { dirname } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { staffSessionOperations, type Sessions } from '../../../../adapters/live/staff-session.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing, direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { create, host, open, pipeline, session, staff, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, send } from '../../../../src/store/task.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { Direction, ReadPosition, TaskKey, staffOfSession, staffedIn, subagentCapacity, type Of, type Project, Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:capacity-queue', roles: [maker.key], subagents: { _tag: 'None' } })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:capacity-pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction,
    ...stagesAndRelations(direction, [{ name: 'Write', role: host.key, reviewer: maker.key }]),
  })
  const active = yield* activateTasks(journal, staffed, selected)
  const started = yield* startWork(journal, active)
  const live = started.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started.state, live }
})

const openRoot = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  send(journal, project.read, key, host, maker)

const keys = ['cap-a', 'cap-b', 'cap-c'].map((name) => TaskKey.make('task:' + name))

test('two separate first work attempts fill both slots, and the third is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    let state = base
    for (const key of keys.slice(0, 2)) {
      state = (yield* openRoot(journal, state, key)).state
      expectConsistent(state)
      state = (yield* startChild(journal, state, key, live, 'Work')).state
      expectConsistent(state)
      expect(state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1, where: 'Subagent' } })
    }
    expect(Number(subagentCapacity(state, staffOfSession(state, live)!).usedSubagents)).toBe(2)
    const busyStaff = staffOfSession(state, live)!
    expect(busyStaff.subagents._tag === 'Present' && Number(subagentCapacity(state, busyStaff).usedSubagents) === Number(busyStaff.subagents.count)).toBe(true)

    state = (yield* openRoot(journal, state, keys[2]!)).state
      expectConsistent(state)
    const refused = yield* Effect.result(startChild(journal, state, keys[2]!, live, 'Work'))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('the live work-child port refuses the third first attempt before launching it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    let state = base
    for (const key of keys.slice(0, 2)) state = (yield* openRoot(journal, state, key)).state
    let launches = 0
    const provider: Sessions = {
      reconcile: () => Effect.void,
      launch: () => Effect.succeed(null),
      stop: () => Effect.void,
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.sync(() => { launches++ }),
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    for (const key of keys.slice(0, 2)) {
      const started = yield* operations.child(live.key, key, 'Work', staffedIn(state))
      state = started.state
      expectConsistent(state)
      expect(state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1, where: 'Subagent' } })
    }
    expect(launches).toBe(2)
    expect(Number(subagentCapacity(state, staffOfSession(state, live)!).usedSubagents)).toBe(2)

    state = (yield* openRoot(journal, state, keys[2]!)).state
      expectConsistent(state)
    const before = state.read
    const refused = yield* Effect.result(operations.child(live.key, keys[2]!, 'Work', staffedIn(state)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
    expect(launches).toBe(2)
    expect(yield* journal.eventsAfter(before)).toEqual([])
  })))))
