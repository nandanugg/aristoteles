import { mkdirSync, writeFileSync } from 'node:fs'
import { journalGuidance } from '../../../services/project.ts'
import { dirname, join, resolve } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { projectSubmission } from '../../../../adapters/web/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection } from '../../../../src/store/task.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { digest } from '../../../services/project.ts'
import {
  Direction, ReadPosition, StaffSessionKey, TaskKey, staffedIn, taskReviewCriteria,
  type LiveSession, type Project, type Of,
  Staff } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { hostTaskGroups, nextHostReview } from '../../../state/host-review.ts'
import { fold } from '../../../state/project.ts'
import { assignTaskReview } from '../../../actions/task-review.ts'

// Codex review 4 · Brief 2C findings 1 and 2. A grouped report is one all-or-nothing act at
// the CLI, the shared submission handler and replay; stopping the group's head returns the
// remaining members to the queue at the group's place in the same append.

const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] } })
const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' } })
const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] } })
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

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

const openGroup = (journal: Journal, base: Project) => Effect.gen(function* () {
  const sa = TaskKey.make('task:group-parent')
  const ra1 = TaskKey.make('task:group-ra1')
  const ra2 = TaskKey.make('task:group-ra2')
  const state = (yield* ownerInput(journal, { read: base.read, ...line(sa), move: 'open',
    input: partition([ra1, ra2], base, sa) })).state
  return { sa, ra1, ra2, state }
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

// The real installed dispatcher: one review credential bound to the head and the group token,
// with the run and pane lifetime the live adapter checks.
const realCli = (path: string, _journal: Journal, live: LiveSession, task: Of<typeof TaskKey>, position: number,
  use: (cli: (args: string[]) => { code: number; out: string; err: string }) => void) => {
  const dir = dirname(dirname(path))
  const socket = bootstrapSocket(dir)
  const reviewRun = '2'.repeat(32)
  const token = 'run.' + reviewRun + '.' + '3'.repeat(64)
  const area = join(dir, '.work', 'test', 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, reviewRun + '.json'), JSON.stringify({
    _tag: 'Review', session: { _tag: 'Session', key: live.key }, verifier: digest(token), queuedIn: position,
    line: { _tag: 'Task', key: task },
  }))
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', socket, ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + live.key.slice(8), 'sleep 90').exitCode).toBe(0)
  expect(mux('new-session', '-d', '-s', 'boot-' + reviewRun, 'sleep 90').exitCode).toBe(0)
  try {
    const cli = (args: string[]) => {
      const result = Bun.spawnSync([process.execPath, resolve(import.meta.dir, '../../../../bin/work.js'),
        args[0]!, token, ...args.slice(1)], {
        cwd: dir, env: { ...process.env, WORK_DIR: dir },
      })
      return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
    }
    use(cli)
  } finally { mux('kill-server') }
}

const workingGroup = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* ready(path)
  const { sa, ra1, ra2, state: opened } = yield* openGroup(journal, base)
  let state = yield* queued(journal, opened, ra1, live)
  state = yield* queued(journal, state, ra2, live)
  const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
  state = dispatched.state
  const phase = state.tasks.get(ra1)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected assignment')
  return { journal, live, state, sa, ra1, ra2, token: phase.assignment.queuedIn }
})

test('the installed CLI refuses a head-only group report and files the full group', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, state, ra1, ra2, token } = yield* workingGroup(path)
    writeFileSync(join(dirname(dirname(path)), 'head-only.yaml'), Bun.YAML.stringify(facts(state, ra1)))
    writeFileSync(join(dirname(dirname(path)), 'full.yaml'), Bun.YAML.stringify({ members: [
      { task: ra1, facts: facts(state, ra1) }, { task: ra2, facts: facts(state, ra2) },
    ] }))
    realCli(path, journal, live, ra1, token, (cli) => {
      const wait = cli(['wait'])
      expect(wait).toMatchObject({ code: 0 })
      expect(wait.out).toContain('members: ' + ra1 + ', ' + ra2)
      // Every member's facts are required: the head's alone is refused and writes nothing.
      const partial = cli(['review', ra1, '--on=' + state.read, '--file=head-only.yaml'])
      expect(partial).toMatchObject({ code: 1 })
      expect(partial.err).toContain('one fact set for every member')
      expect(cli(['wait'])).toMatchObject({ code: 0 })
      const full = cli(['review', ra1, '--on=' + state.read, '--file=full.yaml'])
      expect(full).toMatchObject({ code: 0 })
    })
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const after = Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))!
    expect(after.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(after.tasks.get(ra2)?.phase._tag).toBe('Done')
    const reports = events.filter((event) => event.number > state.read && event.line === 'Task' &&
      event.from === 'Reviewing').slice(0, 2).map((event) => {
      if (event.line !== 'Task') throw new Error('Expected a task report')
      return [event.key, event.move] as const
    })
    expect(reports).toEqual([[ra1, 'next'], [ra2, 'next']])
  })))))

test('replay refuses a journal cut inside a grouped report', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, state, ra1, ra2 } = yield* workingGroup(path)
    const reported = yield* groupReview(journal, state, ra1, live, [
      { task: ra1, facts: facts(state, ra1) }, { task: ra2, facts: facts(state, ra2) },
    ])
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const head = events.findIndex((event) => event.number > state.read && event.line === 'Task' &&
      event.key === ra1 && event.from === 'Reviewing' && event.move === 'next')
    expect(head).toBeGreaterThan(0)
    // The cut has the head's report and none of the peer's: not a project.
    expect(fold(events.slice(0, head + 1), null, journalGuidance(journal).snapshot())).toMatchObject({ _tag: 'Failure' })
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(reported)
  })))))

test('the shared submission handler refuses a head-only group report', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, state, ra1, token } = yield* workingGroup(path)
    const actor = { _tag: 'Review' as const, session: live, line: 'Task' as const, key: ra1, queuedIn: token }
    const post = (input: unknown) => projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify(input),
    })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    const partial = yield* post({ read: state.read, line: 'Task', key: ra1, move: 'review',
      input: { members: [{ task: ra1, facts: facts(state, ra1) }] } })
    expect(partial.status).toBe(400)
    expect(JSON.stringify(yield* Effect.promise(() => partial.json()))).toContain('one fact set for every member')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

// The probe's group of two parent reviews: two different parents whose reviews share one
// guidance tier, so one fresh review opens both.
const stopHead = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* ready(path)
  const a = TaskKey.make('task:stop-a')
  const b = TaskKey.make('task:stop-b')
  const childA = TaskKey.make('task:stop-child-a')
  const childB = TaskKey.make('task:stop-child-b')
  const pa = yield* ownerInput(journal, { ...line(a), read: base.read, move: 'open', input: partition([childA], base, a) })
  const pb = yield* ownerInput(journal, { ...line(b), read: pa.state.read, move: 'open', input: partition([childB], pa.state, b) })
  let state = yield* queued(journal, pb.state, childA, live)
  state = yield* queued(journal, state, childB, live)
  state = (yield* startChild(journal, state, childA, live, 'Review')).state
  state = yield* groupReview(journal, state, childA, live, [
    { task: childA, facts: facts(state, childA) }, { task: childB, facts: facts(state, childB) },
  ])
  state = (yield* startChild(journal, state, a, live, 'Review')).state
  const head = state.tasks.get(a)?.phase
  if (head?._tag !== 'Reviewing' || head.assignment._tag !== 'Assigned') throw new Error('Expected the group head')
  const token = head.assignment.queuedIn
  const asked = yield* ownerInput(journal, { ...line(a), read: state.read, move: 'drop',
    input: { why: 'No longer needed.' } })
  return { journal, live, state: asked.state, a, b, token, read: asked.state.read }
})

test('stopping the group head through the installed CLI returns the peer to the queue in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, state, a, b, token, read } = yield* stopHead(path)
    writeFileSync(join(dirname(dirname(path)), 'stopped.yaml'), Bun.YAML.stringify({
      _tag: 'NotStarted',
      evidence: [{ source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' } }],
    }))
    realCli(path, journal, live, a, token, (cli) => {
      const wait = cli(['wait'])
      expect(wait).toMatchObject({ code: 0 })
      expect(wait.out).toContain('[guide live-work]')
      expect(wait.out).not.toContain('members:')
      const stopped = cli(['stopped', a, '--on=' + read, '--file=stopped.yaml'])
      expect(stopped).toMatchObject({ code: 0 })
    })
    const after = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))!
    expect(after.tasks.get(a)?.phase._tag).toBe('Dropped')
    // The peer is back in the queue at the group's place, not stranded as Assigned.
    expect(after.tasks.get(b)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: token },
    })
    expect(nextHostReview(after)?.key).toBe(b)
    expect(hostTaskGroups(after).map(({ members }) => members.map(({ key }) => key))).toEqual([[b]])
    // The release lands in the stop's own append; the stop itself drops the head.
    const stopped = yield* journal.eventsAfter(state.read)
    expect(stopped.slice(0, 2).map((event) => [event.line, event.move, event.line === 'Task' ? event.key : undefined]))
      .toEqual([['Task', 'stopped', a], ['Task', 'release', b]])
    expect(stopped[0]?.actor._tag).toBe('Session')
    expect(stopped[1]?.actor).toEqual({ _tag: 'Human' })
    // A fresh review can still dispatch the peer, so the stop did not strand it.
    const ended = (yield* observeSession(journal, after, live.key, 'Ended')).state
    const replacement = { ...session, key: StaffSessionKey.make('session:stop-replacement') }
    const started = (yield* startSession(journal, ended, {
      key: replacement.key, staff: hostStaff.key, address: replacement.address, staffedIn: staffedIn(after),
    })).state
    const current = started.sessions.get(replacement.key)
    if (current?._tag !== 'Live') throw new Error('Missing replacement host session')
    const assigned = (yield* assignTaskReview(journal, started, b, current)).state
    expect(assigned.tasks.get(b)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

// The authority is the session named in `work`, through its review credential: a Staff/Host
// session alone cannot confirm a Review stop.
test('a staff session cannot confirm a review stop; the review credential must', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, a, token, read } = yield* stopHead(path)
    const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify({ ...line(a), read, move: 'stopped',
        input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } } }),
    })).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Staff' as const, session: live }),
    }))
    expect(response.status).not.toBe(200)
    expect(yield* journal.eventsAfter(read)).toEqual([])
  })))))

// The group head's own review credential confirms the stop: the head drops and the peer is
// released back to the queue in the same append.
test('the head reviewer’s stop drops the head and releases the peer', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, a, b, token, read } = yield* stopHead(path)
    const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify({ ...line(a), read, move: 'stopped',
        input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } } }),
    })).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Review' as const, session: live, ...line(a), queuedIn: token }),
    }))
    expect(response.status).toBe(200)
    const after = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))!
    expect(after.tasks.get(a)?.phase._tag).toBe('Dropped')
    expect(after.tasks.get(b)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: token },
    })
  })))))
