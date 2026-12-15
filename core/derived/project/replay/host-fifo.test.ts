import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing, cliProposal, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../../src/store/task.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { Authority, recordObserved, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { assignTaskReview } from '../../../actions/task-review.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  ContractText, Direction, EventNumber, ProposalKey, ReadPosition, StaffSessionKey, TaskKey, copyProjectGuidance, staffOfSession, staffedIn, subagentCapacity, taskReviewCriteria,
  type LiveSession, type Project, type Task, type Of,
  Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { mayAssignTaskReview } from '../../../derived/project/review.ts'
import { hostTaskGroups, hostTaskQueue, nextHostReview } from '../../../state/host-review.ts'
import { fold, foldWithHistory } from '../../../state/project.ts'
import { reviewMembers, taskReviewWaitText } from '../../../../adapters/cli/project.ts'
import { projectSubmission } from '../../../../adapters/web/project.ts'
import { staffSessionOperations, type Sessions } from '../../../../adapters/live/staff-session.ts'
import { integer, readTrace, record, registeredChecks } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const checks = ['hostFifoOrder', 'hostFifoGrouping', 'hostFifoQueueOrder', 'hostFifoSlotRelease'] as const
const modelChecks = [...checks, 'hostFifoReport', 'hostFifoAttribution'] as const
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (check: string, kind: typeof kinds[number]) =>
  join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz')

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' } })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const queueWait = 'Wait for review in the host queue. The host opens the review.'

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, staged)
  const started = yield* startWork(journal, active)
  const live = started.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started.state, live }
})

const openRoot = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  send(journal, project.read, key, host, maker)

const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...line(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const facts = (project: Project, key: Of<typeof TaskKey>, file = key + '.txt') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  const evidence = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' } } as const
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) => criterion._tag === 'Rule'
      ? { _tag: 'Holds', criterion, evidence }
      : criterion._tag === 'Standard' ? { _tag: 'Holds', criterion, evidence }
        : { _tag: 'Holds', criterion, evidence }),
    findings: [],
  }
}

const partition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  const part = (task: Of<typeof TaskKey>) => ({
    task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
    reviewer: draft.reviewer,
    labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1', order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.',
  })
  return {
    ...draft, _tag: 'Partition' as const,
    partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
      parts: parts.map(part) },
  }
}

const queueOf = (journal: Journal, project: Project) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), () => hostTaskQueue(project).map(({ key }) => key))

test('the host FIFO witnesses are registered and share a model revision', () => {
  const registered = registeredChecks(resolve(import.meta.dir, '../../../..'))
  for (const check of modelChecks) {
    expect(registered).toContain(check)
    const traces = kinds.map((kind) => readTrace(fixture(check, kind), check, kind))
    expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
    expect(traces.every(({ states }) => states.length > 1)).toBe(true)
  }
})

test('a ready review cannot jump the host queue', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const parent = TaskKey.make('task:second-parent')
    let state = (yield* openRoot(journal, project, first)).state
    // The child reviews under its direction, so it is a different group from the root.
    state = (yield* ownerInput(journal, { read: state.read, ...line(parent), move: 'open',
      input: partition([second], state, parent) })).state
    state = yield* queued(journal, state, first, live)
    expectConsistent(state)
    state = yield* queued(journal, state, second, live)
    expectConsistent(state)
    expect(yield* queueOf(journal, state)).toEqual([first, second])
    expect(nextHostReview(state)?.key).toBe(first)
    const refused = yield* Effect.result(assignTaskReview(journal, state, second, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    // A journal record that bypasses the scheduler still meets the fold's own FIFO rule.
    const forced = yield* Effect.result(recordObserved(journal, { _tag: 'Session', key: live.key }, state.read, {
      line: 'Task', key: second, from: 'Reviewing', move: 'assign', input: { staffedIn: staffedIn(state) },
    }))
    expect(forced).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(forced)) expect(String(forced.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    state = (yield* assignTaskReview(journal, state, first, live)).state
    expectConsistent(state)
    expect(state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expect(nextHostReview(state)?.key).toBe(second)
    state = (yield* assignTaskReview(journal, state, second, live)).state
    expectConsistent(state)
    expect(state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

const openGroup = (journal: Journal, base: Project) => Effect.gen(function* () {
  const sa = TaskKey.make('task:group-parent')
  const ra1 = TaskKey.make('task:group-ra1')
  const ra2 = TaskKey.make('task:group-ra2')
  const rb = TaskKey.make('task:group-rb')
  let state = (yield* ownerInput(journal, { read: base.read, ...line(sa), move: 'open',
    input: partition([ra1, ra2], base, sa) })).state
  return { sa, ra1, ra2, rb, state }
})

const groupReview = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession,
  members: readonly { task: Of<typeof TaskKey>; facts: unknown }[],
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group assignment')
  const actor = { _tag: 'Review', session: live, ...line(key), queuedIn: phase.assignment.queuedIn } as const
  return (yield* submit(journal, {
    read: project.read, ...line(key), move: 'review', input: { members },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
})

test('one fresh review serves a waiting group and every member gets its own facts', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, rb, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = (yield* openRoot(journal, state, rb)).state
    expectConsistent(state)
    state = yield* queued(journal, state, rb, live)
    expectConsistent(state)
    state = yield* queued(journal, state, ra2, live)
    expectConsistent(state)
    // The group takes its oldest member's entry, ahead of the unrelated review that
    // arrived between its two members.
    expect(hostTaskGroups(state).map(({ members }) => members.map(({ key }) => key)))
      .toEqual([[ra1, ra2], [rb]])
    expect(hostTaskGroups(state)[0]?.head.key).toBe(ra1)
    expect(nextHostReview(state)?.key).toBe(ra1)

    // One child opens the whole group: one append, both assignments, one group token.
    const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
    state = dispatched.state
    expectConsistent(state)
    const assignment = state.tasks.get(ra1)?.phase
    if (assignment?._tag !== 'Reviewing' || assignment.assignment._tag !== 'Assigned') throw new Error('Missing group head')
    const token = assignment.assignment.queuedIn
    expect([dispatched.event, ...dispatched.following].map((event) =>
      event.line === 'Task' ? [event.key, event.move] : false))
      .toEqual([[ra1, 'assign'], [ra2, 'assign']])
    for (const key of [ra1, ra2]) {
      const phase = state.tasks.get(key)?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group member')
      expect(phase.assignment.queuedIn).toBe(token)
    }
    // The group occupies one host slot; the unrelated review takes the other.
    expect(Number(subagentCapacity(state, staffOfSession(state, live)!).usedSubagents)).toBe(1)
    state = (yield* assignTaskReview(journal, state, rb, live)).state
    expectConsistent(state)
    expect(state.tasks.get(rb)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })

    // One submission carries one fact set per member; each task decides its own move.
    state = yield* groupReview(journal, state, ra1, live, [
      { task: ra1, facts: facts(state, ra1) }, { task: ra2, facts: facts(state, ra2) },
    ])
    expectConsistent(state)
    expect(state.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(state.tasks.get(ra2)?.phase._tag).toBe('Done')
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

test('a group review lands a break only on its own member', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    expectConsistent(state)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    expectConsistent(state)
    const broken = { ...facts(state, ra2), outcomes: facts(state, ra2).outcomes.map((outcome) => ({
      ...outcome, _tag: 'Breaks' as const,
    })) }
    state = yield* groupReview(journal, state, ra1, live, [
      { task: ra1, facts: facts(state, ra1) }, { task: ra2, facts: broken },
    ])
    expectConsistent(state)
    expect(state.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(state.tasks.get(ra2)?.phase).toMatchObject({ _tag: 'Working', attempt: { feedback: { _tag: 'Review' } } })
    expect(state.tasks.get(ra1)?.phase._tag).toBe('Done')
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

test('replay refuses a journal cut inside a grouped dispatch and no lone assign infers a group', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    expectConsistent(state)
    // A single hosted assign cannot claim the group its projection suggests: the cohort
    // must arrive in the same batch.
    const forced = yield* Effect.result(recordObserved(journal, { _tag: 'Session', key: live.key }, state.read, {
      line: 'Task', key: ra1, from: 'Reviewing', move: 'assign', input: { staffedIn: staffedIn(state) },
    }))
    expect(forced).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(forced)) expect(String(forced.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    // The real dispatch writes both assigns; a cut after the head is not a project.
    const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const cut = events.slice(0, events.findIndex(({ number }) => number === dispatched.event.number) + 1)
    expect(Result.isFailure(fold(cut, null, journalGuidance(journal).snapshot()))).toBe(true)
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(dispatched.state)
  })))))

test('hosted dispatch refuses a FIFO jump before launching a provider child', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, rb, state: opened } = yield* openGroup(journal, base)
    let state = (yield* openRoot(journal, opened, rb)).state
    state = yield* queued(journal, state, rb, live)
    expectConsistent(state)
    state = yield* queued(journal, state, ra1, live)
    expectConsistent(state)
    expect(nextHostReview(state)?.key).toBe(rb)
    let launches = 0
    const provider: Sessions = {
      reconcile: () => Effect.void, launch: () => Effect.succeed(null), stop: () => Effect.void,
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: () => Effect.sync(() => { launches++ }),
    }
    const operations = staffSessionOperations(dirname(dirname(path)), journal, provider)
    const refused = yield* Effect.result(operations.child(live.key, ra1, 'Review', staffedIn(state)))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
    // The direct child action, not only the provider-backed operation, names the same wait.
    const direct = yield* Effect.result(startChild(journal, state, ra2, live, 'Review'))
    expect(direct).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(direct)) expect(String(direct.failure.why)).toBe(queueWait)
    expect(launches).toBe(0)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('the CLI files a full review group and wait prints every member', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    expectConsistent(state)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    expectConsistent(state)
    const phase = state.tasks.get(ra1)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group head')
    const token = phase.assignment.queuedIn
    const members = [
      { task: ra1, facts: facts(state, ra1) },
      { task: ra2, facts: facts(state, ra2) },
    ]
    // The CLI's review decoder takes the group's members, and still normalises one fact set.
    const decoded = yield* reviewMembers(ra1, { members })
    expect(decoded.map(({ task }) => task)).toEqual([ra1, ra2])
    expect(yield* reviewMembers(ra1, facts(state, ra1))).toMatchObject([{ task: ra1 }])
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const { history } = Result.getOrThrow(foldWithHistory(events, null, journalGuidance(journal).snapshot()))
    const words = taskReviewWaitText(state, history, events,
      [state.tasks.get(ra1)!, state.tasks.get(ra2)!], ra1, state.read)
    expect(words).toContain('Member ' + ra1)
    expect(words).toContain('Member ' + ra2)
    expect(words).toContain('members: ' + ra1 + ', ' + ra2)
    // The shipped HTTP submission carries the same group and files both members' facts.
    const actor = { _tag: 'Review' as const, session: live, line: 'Task' as const, key: ra1, queuedIn: token }
    const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify({ read: state.read, line: 'Task', key: ra1, move: 'review', input: { members } }),
    })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    expect(response.status).toBe(200)
    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(after.tasks.get(ra2)?.phase._tag).toBe('Done')
    expectConsistent(after)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(after)
  })))))

test('the grouped report traces file each member fact under its own task', () => {
  for (const check of ['hostFifoReport', 'hostFifoAttribution'] as const) for (const kind of kinds) {
    const trace = readTrace(fixture(check, kind), check, kind)
    const last = record(trace.states.at(-1)!.state)
    const review = last.review as ReadonlyMap<number, string>
    const factOf = last.factOf as ReadonlyMap<number, number>
    const own = [...factOf].every(([id, fact]) => id === fact)
    const done = [...review.values()].filter((state) => state === 'Reviewed').length
    if (kind === 'mutant') {
      // The mutant files the group's fact under the first member or completes one member alone.
      expect(own && (done === 0 || done === review.size)).toBe(false)
    } else {
      expect(own).toBe(true)
      expect(done).toBe(2)
      expect([...factOf.keys()].sort()).toEqual([1, 2])
    }
  }
})


test('a released review returns at its original queue entry', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project, live } = yield* ready(path)
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const parent = TaskKey.make('task:second-parent')
    let state = (yield* openRoot(journal, project, first)).state
    state = (yield* ownerInput(journal, { read: state.read, ...line(parent), move: 'open',
      input: partition([second], state, parent) })).state
    state = yield* queued(journal, state, first, live)
    expectConsistent(state)
    state = yield* queued(journal, state, second, live)
    expectConsistent(state)
    const entry = state.tasks.get(first)?.phase
    if (entry?._tag !== 'Reviewing' || entry.assignment._tag !== 'Waiting') throw new Error('Missing first queue entry')
    state = (yield* assignTaskReview(journal, state, first, live)).state
    expectConsistent(state)
    state = (yield* observeSession(journal, state, live.key, 'Ended')).state
    expectConsistent(state)
    expect(state.tasks.get(first)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: entry.assignment.queuedIn },
    })
    const replacement = { ...session, key: StaffSessionKey.make('session:replacement') }
    state = (yield* startSession(journal, state, {
      key: replacement.key, staff: hostStaff.key, address: replacement.address, staffedIn: staffedIn(state),
    })).state
    const current = state.sessions.get(replacement.key)
    if (current?._tag !== 'Live') throw new Error('Missing replacement host session')
    expect(nextHostReview(state)?.key).toBe(first)
    const refused = yield* Effect.result(assignTaskReview(journal, state, second, current))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
    state = (yield* assignTaskReview(journal, state, first, current)).state
    expectConsistent(state)
    expect(state.tasks.get(first)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor: { key: replacement.key } },
    })
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

const fifoPart = (task: Of<typeof TaskKey>) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  reviewer: maker.key,
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1', order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.',
})
const contractLine = (key: string) => ({ line: 'Proposal', key: ProposalKey.make(key) } as const)
const contractValue = (text: string) => ({
  _tag: 'Contract' as const, promises: [ContractText.make(text)], basis: { _tag: 'None' as const },
})
const draftContract = (journal: Journal, project: Project, line: ReturnType<typeof contractLine>,
  parent: Of<typeof TaskKey>, live: LiveSession, text: string) => cliProposal(journal, project, {
  ...line, move: 'open',
  input: { subject: { _tag: 'Contract', parent }, previous: { _tag: 'None' }, value: contractValue(text) },
}, { _tag: 'Staff', session: live })
const submitContract = (journal: Journal, project: Project, line: ReturnType<typeof contractLine>, text: string, live: LiveSession) =>
  cliProposal(journal, project, { ...line, move: 'submit', input: { value: contractValue(text), risk: { _tag: 'None' } } }, { _tag: 'Staff', session: live })

test('an earlier contract review blocks a later task review in the shared host FIFO', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-contract-parent')
    const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
    const opened = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [fifoPart(TaskKey.make('task:fifo-c1')), fifoPart(TaskKey.make('task:fifo-c2'))] },
    } })).state
    const contract = contractLine('proposal:fifo-contract-first')
    const drafted = yield* draftContract(journal, opened, contract, parent, live, 'The first part supplies the second.')
    const submitted = yield* submitContract(journal, drafted.state, contract, 'The first part supplies the second.', live)
    const record = submitted.state.proposals.get(contract.key)
    if (!record) throw new Error('Missing contract proposal')
    const task = TaskKey.make('task:fifo-later-root')
    let state = (yield* openRoot(journal, submitted.state, task)).state
    state = yield* queued(journal, state, task, live)
    expectConsistent(state)
    const refused = yield* Effect.result(assignTaskReview(journal, state, task, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
    const assigned = yield* assignProposalReview(journal, record, session, state.read)
    const phase = assigned.state.proposals.get(contract.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...contract, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session: live, ...contract, queuedIn: phase.assignment.queuedIn })
    const taskAssigned = yield* assignTaskReview(journal, reviewed.state, task, live)
    expect(taskAssigned.state.tasks.get(task)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('an earlier task review blocks a later contract review in the shared host FIFO', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-contract-parent-later')
    const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
    const opened = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [fifoPart(TaskKey.make('task:fifo-l1')), fifoPart(TaskKey.make('task:fifo-l2'))] },
    } })).state
    const task = TaskKey.make('task:fifo-earlier-root')
    let state = (yield* openRoot(journal, opened, task)).state
    state = yield* queued(journal, state, task, live)
    expectConsistent(state)
    const contract = contractLine('proposal:fifo-contract-later')
    const drafted = yield* draftContract(journal, state, contract, parent, live, 'The first part supplies the second.')
    const submitted = yield* submitContract(journal, drafted.state, contract, 'The first part supplies the second.', live)
    const record = submitted.state.proposals.get(contract.key)
    if (!record) throw new Error('Missing contract proposal')
    const refused = yield* Effect.result(assignProposalReview(journal, record, session, submitted.state.read))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
    const taskAssigned = yield* assignTaskReview(journal, submitted.state, task, live)
    const assigned = yield* assignProposalReview(journal, record, session, taskAssigned.state.read)
    expect(assigned.state.proposals.get(contract.key)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('a contract submission rechecks the parent role’s current authority', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-authority-parent')
    const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
    const opened = (yield* ownerInput(journal, { ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: { why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: [fifoPart(TaskKey.make('task:fifo-a1')), fifoPart(TaskKey.make('task:fifo-a2'))] },
    } })).state
    const contract = contractLine('proposal:fifo-authority')
    const drafted = yield* draftContract(journal, opened, contract, parent, live, 'The first part supplies the second.')
    const other = StaffSessionKey.make('session:other-contract')
    const started = (yield* startSession(journal, drafted.state, {
      key: other, staff: queueStaff.key, address: session.address, staffedIn: staffedIn(drafted.state),
    })).state
    const otherLive = started.sessions.get(other)
    if (otherLive?._tag !== 'Live') throw new Error('Missing the other staff session')
    const refused = yield* Effect.result(submitContract(journal, started, contract,
      'The first part supplies the second.', otherLive))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongActor' } })
    expect(started.proposals.get(contract.key)?.phase._tag).toBe('Drafting')
  })))))

// The traces describe the dispatcher; each cast maps the model's reviews to real tasks so
// the derived queue and the scheduler's guard can be read back against the same trace.
type Cast = Readonly<{
  project: Project
  keys: ReadonlyMap<number, Of<typeof TaskKey>>
  base: ReadonlyMap<number, Task>
}>

const reviewPhase = (task: Task, review: string): Task['phase'] => {
  if (task.phase._tag !== 'Reviewing') throw new Error('The FIFO cast needs a reviewing task')
  const current = task.phase
  const entry = current.assignment._tag === 'Waiting' ? current.assignment.queuedIn : EventNumber.make(0)
  if (review === 'Waiting') return { ...current, assignment: { _tag: 'Waiting', queuedIn: entry } }
  if (review === 'Running')
    return { ...current, assignment: {
      _tag: 'Assigned', actor: { _tag: 'Session', key: session.key }, queuedIn: entry } }
  return { _tag: 'Done', result: current.result, outcomes: current.outcomes,
    accepted: { _tag: 'Reviewed' } } as unknown as Task['phase']
}

const view = (cast: Cast, review: ReadonlyMap<number, string>): Project => {
  const tasks = new Map(cast.project.tasks)
  for (const [id, key] of cast.keys)
    tasks.set(key, { ...cast.base.get(id)!, phase: reviewPhase(cast.base.get(id)!, String(review.get(id) ?? 'Waiting')) } as Task)
  return copyProjectGuidance(cast.project, { ...cast.project, tasks } as Project)
}

const castOf = (project: Project, keys: ReadonlyMap<number, Of<typeof TaskKey>>): Cast => ({
  project, keys,
  base: new Map([...keys].map(([id, key]) => [id, project.tasks.get(key)!] as const)),
})

test('the host FIFO traces replay the derived queue and its dispatch guard', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    // Order and slot release: three reviews in three distinct guidance groups, so FIFO
    // applies between them as the model claims. A root reviews the principle, a direct
    // part its direction and a nested part its standard.
    const rootTask = TaskKey.make('task:trace-root')
    const orderParent = TaskKey.make('task:trace-order-parent')
    const directPart = TaskKey.make('task:trace-direct')
    const nestedParent = TaskKey.make('task:trace-nested')
    const nestedPart = TaskKey.make('task:trace-nested-part')
    let state = base
    state = (yield* ownerInput(journal, { read: state.read, ...line(orderParent), move: 'open',
      input: partition([directPart, nestedParent], state, orderParent) })).state
    state = (yield* staffInput(journal, { read: state.read, ...line(nestedParent), move: 'split',
      input: { why: 'Split the stage by meaning.', reviewFit: 'Each part fits one review.',
        parts: [{ task: nestedPart, name: nestedPart, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: maker.key,
        labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1',
          order: { _tag: 'Independent' }, why: 'This part fits one attempt.' }] } })).state
    state = (yield* openRoot(journal, state, rootTask)).state
    expectConsistent(state)
    for (const key of [rootTask, directPart, nestedPart]) state = yield* queued(journal, state, key, live)
    const orderCast = castOf(state, new Map([[1, rootTask], [2, directPart], [3, nestedPart]]))
    const releaseCast = castOf(state, new Map([[1, rootTask], [2, directPart]]))
    // Grouping: two parts of one parent around an unrelated root review.
    const parent = TaskKey.make('task:trace-parent')
    const part1 = TaskKey.make('task:trace-ra1')
    const part2 = TaskKey.make('task:trace-ra2')
    const other = TaskKey.make('task:trace-rb')
    let grouped = (yield* ownerInput(journal, { read: state.read, ...line(parent), move: 'open',
      input: partition([part1, part2], state, parent) })).state
    grouped = yield* queued(journal, grouped, part1, live)
    expectConsistent(grouped)
    grouped = (yield* openRoot(journal, grouped, other)).state
    expectConsistent(grouped)
    grouped = yield* queued(journal, grouped, other, live)
    expectConsistent(grouped)
    grouped = yield* queued(journal, grouped, part2, live)
    expectConsistent(grouped)
    const groupingTasks = new Map([...grouped.tasks].filter(([key]) => [parent, part1, part2, other].includes(key)))
    const groupingCast = { ...castOf(grouped, new Map([[1, part1], [2, other], [3, part2]])), project: copyProjectGuidance(grouped, { ...grouped, tasks: groupingTasks }) }
    const casts = { hostFifoOrder: orderCast, hostFifoGrouping: groupingCast, hostFifoQueueOrder: groupingCast,
      hostFifoSlotRelease: releaseCast }
    for (const check of checks) {
      const cast = casts[check]
      for (const kind of kinds) {
        const trace = readTrace(fixture(check, kind), check, kind)
        let previous = record(trace.states[0]!.state)
        let previousStarted = previous.started as readonly number[]
        let guardedFault = false
        for (const step of trace.states.slice(1)) {
          const modeled = record(step.state)
          const review = modeled.review as ReadonlyMap<number, string>
          // A model whose reviews are all present from init carries no arrival set.
          const arrived = (modeled.arrived as readonly number[] | undefined) ?? [...cast.keys.keys()]
          const current = view(cast, review)
          expectConsistent(current)
          const waiting = arrived.flatMap((id) => {
            const key = cast.keys.get(id)
            return key ? [key] : []
          })
          const derived = hostTaskQueue(current).map(({ key }) => key).filter((key) => waiting.includes(key))
          const queue = (modeled.queue as readonly number[]).flatMap((id) => {
            const key = cast.keys.get(id)
            return key ? [key] : []
          })
          if (kind === 'mutant' && JSON.stringify(derived) !== JSON.stringify(queue)) {
            guardedFault = true
            break
          }
          expect(derived).toEqual(queue)
          const started = modeled.started as readonly number[]
          if (step.action === 'dispatch') {
            const id = integer(picked(step.picks.id)) as number
            const before = view(cast, previous.review as ReadonlyMap<number, string>)
            const task = before.tasks.get(cast.keys.get(id)!)
            if (!task) throw new Error('Missing dispatch task')
            const allowed = mayAssignTaskReview(before, task, live)
            const grew = started.length > previousStarted.length
            if (Result.isSuccess(allowed) !== grew) {
              expect(kind).toBe('mutant')
              guardedFault = true
              break
            }
          }
          previousStarted = started
          previous = modeled
        }
        if (kind === 'mutant') expect(guardedFault).toBe(true)
      }
    }
  })))),
)

test('the scheduler and the replay derive the same host FIFO on the same journal', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:replay-parent')
    const ra1 = TaskKey.make('task:replay-ra1')
    const ra2 = TaskKey.make('task:replay-ra2')
    const rb = TaskKey.make('task:replay-rb')
    let state = (yield* ownerInput(journal, { read: base.read, ...line(parent), move: 'open',
      input: partition([ra1, ra2], base, parent) })).state
    state = yield* queued(journal, state, ra1, live)
    expectConsistent(state)
    state = (yield* openRoot(journal, state, rb)).state
    expectConsistent(state)
    state = yield* queued(journal, state, rb, live)
    expectConsistent(state)
    state = yield* queued(journal, state, ra2, live)
    expectConsistent(state)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    expectConsistent(state)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    // The replay folds the journal from its start; the live state is what the scheduler
    // dispatched. Both read the same waiting entries, so both name the same FIFO.
    const replayed = Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))!
    expect(hostTaskQueue(replayed).map(({ key }) => key)).toEqual(hostTaskQueue(state).map(({ key }) => key))
    expect(nextHostReview(replayed)?.key).toBe(nextHostReview(state)?.key)
    // Each assignment in the journal took the head of the queue derived at that prefix.
    const assigned: Of<typeof TaskKey>[] = []
    for (const [index, event] of events.entries()) {
      if (event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'assign') continue
      // The group's head takes the queue; the rest of its members follow in the same append.
      if (event.key !== ra2)
        expect(nextHostReview(Result.getOrThrow(fold(events.slice(0, index), null, journalGuidance(journal).snapshot()))!)?.key).toBe(event.key)
      assigned.push(event.key)
    }
    // One grouped dispatch places both members ahead of the unrelated review.
    expect(assigned).toEqual([ra1, ra2])
  })))),
)

// B19: once grouped, members stay grouped. A released group returns at the group's place
// (its oldest member's original entry), not each member's own earlier place.
test('a released group returns to the queue at the group’s place', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, rb, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = (yield* openRoot(journal, state, rb)).state
    expectConsistent(state)
    state = yield* queued(journal, state, rb, live)
    expectConsistent(state)
    state = yield* queued(journal, state, ra2, live)
    expectConsistent(state)
    const groupPlace = state.tasks.get(ra1)?.phase
    if (groupPlace?._tag !== 'Reviewing' || groupPlace.assignment._tag !== 'Waiting')
      throw new Error('Missing group head entry')
    const unrelated = state.tasks.get(rb)?.phase
    if (unrelated?._tag !== 'Reviewing' || unrelated.assignment._tag !== 'Waiting')
      throw new Error('Missing unrelated entry')
    const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
    const released = yield* observeSession(journal, dispatched.state, live.key, 'Ended')
    const group = hostTaskGroups(released.state)
    expect(group.map(({ members }) => members.map(({ key }) => key))).toEqual([[ra1, ra2], [rb]])
    expect(group[0]?.position).toBe(groupPlace.assignment.queuedIn)
    for (const key of [ra1, ra2])
      expect(released.state.tasks.get(key)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: groupPlace.assignment.queuedIn },
      })
    // The later member keeps no earlier place of its own; it returns with the group.
    expect(released.state.tasks.get(ra2)?.phase).not.toMatchObject({
      assignment: { queuedIn: unrelated.assignment.queuedIn },
    })
    expect(nextHostReview(released.state)?.key).toBe(ra1)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(released.state)
  })))))

// A requested stop on a non-head member is acknowledged with the group credential; a
// group report that still names the stopping member gets the drop notice.
test('a non-head group member stops under the group credential', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const a = TaskKey.make('task:stop-a')
    const b = TaskKey.make('task:stop-b')
    const childA = TaskKey.make('task:stop-child-a')
    const childB = TaskKey.make('task:stop-child-b')
    const pa = yield* ownerInput(journal, { ...line(a), read: base.read, move: 'open', input: partition([childA], base, a) })
    const pb = yield* ownerInput(journal, { ...line(b), read: pa.state.read, move: 'open', input: partition([childB], pa.state, b) })
    let state = yield* queued(journal, pb.state, childA, live)
    state = yield* queued(journal, state, childB, live)
    expectConsistent(state)
    state = (yield* startChild(journal, state, childA, live, 'Review')).state
    expectConsistent(state)
    state = yield* groupReview(journal, state, childA, live, [
      { task: childA, facts: facts(state, childA) }, { task: childB, facts: facts(state, childB) },
    ])
    expectConsistent(state)
    // Both parent reviews form one group; the head's credential serves both.
    state = (yield* startChild(journal, state, a, live, 'Review')).state
    expectConsistent(state)
    const head = state.tasks.get(a)?.phase
    if (head?._tag !== 'Reviewing' || head.assignment._tag !== 'Assigned') throw new Error('Missing group head')
    expect(state.tasks.get(b)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    const token = head.assignment.queuedIn
    const actor = { _tag: 'Review' as const, session: live, ...line(a), queuedIn: token }
    const submitHttp = (input: unknown) => projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify(input),
    })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    const asked = yield* ownerInput(journal, { ...line(b), read: state.read, move: 'drop', input: { why: 'B is no longer needed.' } })
    expect(asked.state.tasks.get(b)?.phase).toMatchObject({ _tag: 'Requested' })
    // A report that still names the stopping member is refused with the drop notice.
    const refused = yield* submitHttp({ ...line(a), read: asked.state.read, move: 'review',
      input: { members: [{ task: a, facts: facts(asked.state, a, childA + '.txt') }, { task: b, facts: facts(asked.state, b, childB + '.txt') }] } })
    expect(refused.status).toBe(409)
    expect(JSON.stringify(yield* Effect.promise(() => refused.json()))).toContain('Confirm the stop')
    // The group credential acknowledges the non-head stop through the shipped HTTP route.
    const stopped = yield* submitHttp({ ...line(b), read: asked.state.read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } } })
    expect(stopped.status).toBe(200)
    const afterStop = yield* readOpenProject(journal)
    expect(afterStop.tasks.get(b)?.phase).toMatchObject({ _tag: 'Dropped', why: 'B is no longer needed.' })
    // Reporting the remaining member completes it.
    const rest = yield* submitHttp({ ...line(a), read: afterStop.read, move: 'review',
      input: { members: [{ task: a, facts: facts(afterStop, a, childA + '.txt') }] } })
    expect(rest.status).toBe(200)
    const done = yield* readOpenProject(journal)
    expect(done.tasks.get(a)?.phase._tag).toBe('Done')
    expect(done.tasks.get(b)?.phase._tag).toBe('Dropped')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))))
