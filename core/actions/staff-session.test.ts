import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { Effect, Result, Schema } from 'effect'
import { waitOnProject } from '../../adapters/cli/commands/project.ts'
import { startSession, open, session, staff, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { begin, commandOutcomes, resultInput, send, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { initialStaffing, launchStaff, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { staffedIn,
  HumanMember, ReadPosition, SessionCount, StaffSessionKey, SubagentCount, TaskKey, capacity, staffByKey, type Staff, type StaffingPlan,
} from '../schema/project.ts'
import { applyEvent, readPosition } from '../state/project.ts'
import { acceptStaffing } from '../../src/store/proposal.probe.ts'
import { observeSession, readOpenProject, startChild } from './staff-session.ts'

const address = session.key
const rejected = (code: string) => ({ _tag: 'Failure', failure: { code } })

test('shared staff covers both roles and a stale staffing plan or a duplicate lifetime refuses', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const plan = initialStaffing()
    const [host, other] = [...plan.staff.values()]
    if (host?._tag !== 'Staff' || other?._tag !== 'Staff') throw new Error('Expected AI staff')
    const equalRoles: Staff = { ...other, roles: host.roles }
    const noSubagents = { ...host!, subagents: SubagentCount.make(0) }
    expect(yield* Effect.result(acceptStaffing(journal, project, { ...plan, staff: new Map([[noSubagents.key, noSubagents], [other.key, other]]) })))
      .toMatchObject(rejected('StaffingMinimum'))
    expect(yield* Effect.result(acceptStaffing(journal, project, { ...plan, staff: new Map([[host.key, host], [equalRoles.key, equalRoles]]) })))
      .toMatchObject(rejected('InvalidInput'))
    const launched = yield* launchStaff(journal, project, 0, 1)
    const current = yield* readOpenProject(journal)
    const subscription = {
      ...plan.subscriptions.get(staff.subscription.key)!, sessions: { _tag: 'Limited', max: SessionCount.make(1) },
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
    expect(resumed.sessions.get(session.key)).toMatchObject({ _tag: 'Live', pane: session.pane })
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

test('a live AI staff key cannot change into a Human', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    yield* launchStaff(journal, project, 1, 1)
    yield* launchStaff(journal, project, 0, 2)
    const key = StaffSessionKey.make('session:1')
    const current = yield* readOpenProject(journal)
    expect(current.sessions.get(key)).toMatchObject({ _tag: 'Live' })
    const plan = initialStaffing()
    const other = [...plan.staff.values()].find((member) => String(member.key) === 'staff:other')
    if (other?._tag !== 'Staff') throw new Error('Expected AI staff')
    const person = Schema.decodeUnknownSync(HumanMember)({
      _tag: 'Human', key: other.key, name: current.owner.name, roles: other.roles,
    })
    const changed: StaffingPlan = { ...plan, staff: new Map([...plan.staff]).set(person.key, person) }
    expect(yield* Effect.result(acceptStaffing(journal, current, changed)))
      .toMatchObject(rejected('InvalidInput'))
    // Ending the session releases the key for the kind change.
    yield* observeSession(journal, current, key, 'Ended')
    const accepted = yield* acceptStaffing(journal, yield* readOpenProject(journal), changed)
    expect(staffByKey(accepted, person.key)).toMatchObject({ _tag: 'Human', name: current.owner.name })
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
    const db = yield* Effect.acquireRelease(Effect.sync(() => new Database(path)), (db) => Effect.sync(() => db.close()))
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
    yield* startSession(journal, after, { key: continued.key, staff: continued.staff, pane: continued.pane, staffedIn: staffedIn(after) })
    const latest = yield* readOpenProject(journal)
    yield* startChild(journal, latest, ongoing, continued, 'Work')
    expect((yield* readOpenProject(journal)).tasks.get(ongoing)).toMatchObject({
      retryCount: 0, phase: { _tag: 'Working', attempt: { number: 2, actor: { key: continued.key } } },
    })
    expect(yield* Effect.result(begin(journal, latest.read))).toMatchObject(rejected('RetiredSession'))
  }))),
))
