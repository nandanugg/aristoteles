import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { dirname } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { staffSessionOperations, type Sessions } from '../../../../adapters/live/staff-session.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { create, host, open, pipeline, session, staff, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, send } from '../../../../src/store/task.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { ReadPosition, TaskKey, staffOfSession, staffedIn, subagentCapacity, type Of, type Project , AiStaff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'

const hostStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, roles: [host.key], subagents: 2 })
const queueStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, key: 'staff:capacity-queue', roles: [maker.key], subagents: 0 })
const pipelineStaff = Schema.decodeUnknownSync(AiStaff)({ ...staff, key: 'staff:capacity-pipeline', roles: [pipeline.key], subagents: 1 })

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed)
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
    expect(Number(subagentCapacity(state, staffOfSession(state, live)!).freeSubagents)).toBe(0)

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
