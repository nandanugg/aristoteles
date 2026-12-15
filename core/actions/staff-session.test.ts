import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Database } from 'bun:sqlite'
import { Effect, Result, Schema } from 'effect'
import { waitOnProject } from '../../adapters/cli/commands/project.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { projectEvents } from '../../adapters/web/project.ts'
import { startSession, create, open, ownerInput, session, staff, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { begin, commandOutcomes, resultInput, send, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { initialStaffing, launchStaff, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { staffedIn,
  Projection, ProposalValue, ReadPosition, SessionCount, StaffSessionKey, StoredEvents, SubagentCount, TaskKey, capacity, staffByKey, Address, type Staff, type StaffingPlan,
} from '../schema/project.ts'
import { journalGuidance } from '../services/project.ts'
import { applyEvent, fold, readPosition } from '../state/project.ts'
import { acceptStaffing } from '../../src/store/proposal.probe.ts'
import { observeSession, readOpenProject, recordStaffCheck, startChild } from './staff-session.ts'

const address = session.key
const rejected = (code: string) => ({ _tag: 'Failure', failure: { code } })

test('a session acknowledges a thread address and the fold keeps it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const key = StaffSessionKey.make('session:' + '2'.repeat(32))
    const thread = {
      _tag: 'Thread', thread: Address.Thread.make('import:instance:session'),
      environment: Address.Environment.make('environment-1'),
    } as const
    yield* startSession(journal, opened.state, {
      key, staff: staff.key, address: thread, staffedIn: staffedIn(opened.state),
    })
    expect((yield* readOpenProject(journal)).sessions.get(key)).toMatchObject({ _tag: 'Live', address: thread })
  }))),
))

test('shared staff covers both roles and a stale staffing plan or a duplicate lifetime refuses', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const plan = initialStaffing()
    const [host, other] = [...plan.staff.values()]
    if (!host || !other) throw new Error('Expected AI staff')
    const equalRoles: Staff = { ...other, roles: host.roles,
      subagents: { _tag: 'Present', count: SubagentCount.make(2), model: staff.model, roles: host.roles } }
    const noSubagents = { ...host!, subagents: { _tag: 'None' as const } }
    expect(yield* Effect.result(acceptStaffing(journal, project, { ...plan, staff: new Map([[noSubagents.key, noSubagents], [other.key, other]]) })))
      .toMatchObject(rejected('StaffingMinimum'))
    expect(yield* Effect.result(acceptStaffing(journal, project, { ...plan, staff: new Map([[host.key, host], [equalRoles.key, equalRoles]]) })))
      .toMatchObject(rejected('InvalidInput'))
    const launched = yield* launchStaff(journal, project, 0, 1)
    const current = yield* readOpenProject(journal)
    const subscription = {
      ...plan.subscriptions.get(staff.subscription)!, sessions: { _tag: 'Limited', max: SessionCount.make(1) },
    } as const
    const fewer: StaffingPlan = { ...plan, subscriptions: new Map([[subscription.key, subscription]]) }
    yield* acceptStaffing(journal, current, fewer)
    expect(yield* Effect.result(launchStaff(journal, project, 1, 2))).toMatchObject(rejected('Stale'))
    const changed = yield* readOpenProject(journal)
    expect(yield* Effect.result(launchStaff(journal, changed, 1, 2))).toMatchObject(rejected('NoCapacity'))
    expect(yield* Effect.result(launchStaff(journal, changed, 0, 2))).toMatchObject(rejected('WrongMove'))
    expect(staffByKey(changed, staff.key)?.roles).toHaveLength(2)
    expect(staffedIn(changed) > readPosition(launched.state)).toBe(true)
    expect((yield* readOpenProject(journal)).read).toBe(changed.read)
  }))),
))

test('pause holds the attempt and its slot, and reset requires a fresh read on the same session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const second = TaskKey.make('task:held-child')
    yield* send(journal, working.state.read, second)
    yield* startChild(journal, yield* readOpenProject(journal), second, session, 'Work')
    const project = yield* readOpenProject(journal)
    expect((yield* waitOnProject(journal, Effect.succeed(session.key))).step).toMatchObject({ _tag: 'Available' })
    yield* observeSession(journal, project, address, 'Paused')
    const paused = yield* readOpenProject(journal)
    expect(paused.sessions.get(session.key)?._tag).toBe('Paused')
    expect(Number(capacity(paused, staff)?.liveSessions)).toBe(0)
    expect(yield* Effect.result(waitOnProject(journal, Effect.succeed(session.key)))).toMatchObject(rejected('RetiredSession'))
    expect(capacity(paused, staff)?.usedSubagents).toBe(SubagentCount.make(1))
    expect(paused.tasks.get(second)).toEqual(project.tasks.get(second))
    expect(yield* Effect.result(staffInput(journal, resultInput(paused.read), session))).toMatchObject(rejected('RetiredSession'))
    const { state: resumed } = yield* observeSession(journal, paused, address, 'Live')
    expect(resumed.sessions.get(session.key)).toMatchObject({ _tag: 'Live', address: session.address })
    expect(resumed.tasks.get(taskKey)).toEqual(working.state.tasks.get(taskKey))
    expect(yield* Effect.result(staffInput(journal, resultInput(project.read), session))).toMatchObject({
      _tag: 'Failure', failure: { code: 'Stale', why: expect.stringContaining('Run work wait') },
    })
    const reported = yield* staffInput(journal, resultInput(resumed.read), session)
    expect(reported.event.actor).toEqual({ _tag: 'Session', key: session.key })
    expect(applyEvent(resumed, { ...reported.event, read: ReadPosition.make(project.read) })).toMatchObject(rejected('Stale'))
    expect((yield* readOpenProject(journal)).read).toBe(reported.state.read)
  }))),
))

test('confirmed crash restarts Working, keeps reviewed output and makes assigned reviews wait', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const result = yield* staffInput(journal, resultInput(readPosition(working.state)))
    yield* commandOutcomes(journal, readPosition(result.state))
    const project = yield* readOpenProject(journal)
    yield* startChild(journal, project, taskLine.key, session, 'Review')
    const ongoing = TaskKey.make('task:ongoing')
    const sent = yield* send(journal, (yield* readOpenProject(journal)).read, ongoing)
    yield* startChild(journal, yield* readOpenProject(journal), ongoing, session, 'Work')
    const before = yield* readOpenProject(journal)
    expect(Number(capacity(before, staff)?.usedSubagents)).toBe(2)
    const db = yield* Effect.acquireRelease(Effect.sync(() => new Database(join(path, 'journal.db'))), (db) => Effect.sync(() => db.close()))
    db.exec(`CREATE TRIGGER fail_retirement BEFORE INSERT ON project_event
      WHEN json_extract(NEW.event, '$.move') = 'restart'
      BEGIN SELECT RAISE(ABORT, 'lost task restart'); END`)
    const retire = observeSession(journal, before, address, 'Ended')
    expect(yield* Effect.result(retire)).toMatchObject(rejected('Unavailable'))
    expect(yield* journal.eventsAfter(before.read)).toEqual([])
    expect(yield* readOpenProject(journal)).toEqual(before)
    db.exec('DROP TRIGGER fail_retirement')
    const ended = yield* retire
    const sessionOnly = Result.getOrThrow(applyEvent(before, ended.event))
    expect(sessionOnly.tasks).toEqual(before.tasks)
    expect(ended.following).toMatchObject([
      { line: 'Task', from: 'Reviewing', move: 'release', key: taskKey, input: { session: address } },
      { line: 'Task', from: 'Working', move: 'restart', key: ongoing, input: { session: address } },
    ])
    const after = yield* readOpenProject(journal)
    expect(after).toEqual(ended.state)
    expect(after.read).not.toBe(readPosition(sent.state))
    expect(after.sessions.get(session.key)?._tag).toBe('Ended')
    expect(after.tasks.get(ongoing)).toMatchObject({ retryCount: 0, phase: { _tag: 'Sent' } })
    const afterPhase = after.tasks.get(ongoing)?.phase
    if (afterPhase?._tag !== 'Sent') throw new Error('Expected the restarted queue entry')
    expect(afterPhase.lastAttempt).toMatchObject({ _tag: 'Attempted', number: 1 })
    const previous = before.tasks.get(taskKey)?.phase
    const released = after.tasks.get(taskKey)?.phase
    if (previous?._tag !== 'Reviewing' || previous.assignment._tag !== 'Assigned') throw new Error('The review must already be assigned')
    expect(released).toEqual({ ...previous, assignment: { _tag: 'Waiting', queuedIn: previous.assignment.queuedIn } })
    expect(Number(capacity(after, staff)?.usedSubagents)).toBe(0)
    const continued = { ...session, key: StaffSessionKey.make('session:2') }
    yield* startSession(journal, after, { key: continued.key, staff: continued.staff, address: continued.address, staffedIn: staffedIn(after) })
    const latest = yield* readOpenProject(journal)
    yield* startChild(journal, latest, ongoing, continued, 'Work')
    expect((yield* readOpenProject(journal)).tasks.get(ongoing)).toMatchObject({
      retryCount: 0, phase: { _tag: 'Working', attempt: { number: 2, actor: { key: continued.key } } },
    })
    expect(yield* Effect.result(begin(journal, latest.read))).toMatchObject(rejected('RetiredSession'))
  }))),
))

test('recordStaffCheck returns null without appending an event when the check tag is already recorded', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: session.address, staffedIn: staffedIn(opened.state),
    })
    const first = yield* recordStaffCheck(journal, live.state, session.key, { _tag: 'Metered' })
    expect(first?.event).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'check', input: { check: { _tag: 'Metered' } },
    })
    const readBefore = first!.state.read
    expect(yield* recordStaffCheck(journal, first!.state, session.key, { _tag: 'Metered' })).toBeNull()
    expect(yield* journal.eventsAfter(readBefore)).toEqual([])
  }))),
))

test('confirmed session end closes a pending drop alongside restarting other work in the same append', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = (yield* toWorking(journal)).state
    const other = TaskKey.make('task:continue')
    const sent = (yield* send(journal, first.read, other)).state
    const working = (yield* staffInput(journal, { line: 'Task', key: other, read: sent.read, move: 'next', input: {} })).state
    const pending = (yield* ownerInput(journal, {
      ...taskLine, read: working.read, move: 'drop',
      input: { why: 'The intended work has changed.' },
    })).state
    const paused = (yield* observeSession(journal, pending, session.key, 'Paused')).state
    const ended = yield* observeSession(journal, paused, session.key, 'Ended')
    expect(ended.following).toMatchObject([{ key: taskKey, move: 'close' }, { key: other, move: 'restart' }])
    expect(ended.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
    expect(ended.state.tasks.get(other)?.phase._tag).toBe('Sent')
    expect(Result.isFailure(fold([ended.event, ended.following[0]!], paused, journalGuidance(journal).snapshot()))).toBe(true)
    expect(Result.getOrThrow(fold([ended.event, ...ended.following], paused, journalGuidance(journal).snapshot()))).toEqual(ended.state)
    const events = (yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) => event.number <= paused.read)
    const page = Result.getOrThrow(openPageProject({
      ...Schema.encodeSync(Schema.Struct({ project: Projection, events: StoredEvents }))({ project: paused, events }),
      guidance: [...journalGuidance(journal).snapshot()].map(([key, value]) => ({
        key, value: Schema.encodeSync(ProposalValue)(value),
      })),
    }, () => {}))
    const payload = yield* projectEvents(journal, paused.read)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => payload.json())))).toEqual(ended.state)
    expect(yield* readOpenProject(journal)).toEqual(ended.state)
  }))),
))
