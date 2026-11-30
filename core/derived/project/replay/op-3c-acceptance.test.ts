import { Database } from 'bun:sqlite'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../../../../adapters/live/bootstrap.ts'
import { startProjectServer } from '../../../../adapters/web/project-server.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { hostTaskGroups } from '../../../state/host-review.ts'
import {
  ContractText, Direction, EventNumber, ProposalKey, ReadPosition, Staff, TaskKey,
  type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { digest } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { cliProposal, evidence } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'

// Brief 3 c finding 4: an acceptance validates its exact move, read and companions under the
// lock before any recheck child is stopped. The stale request below goes through the shipped
// HTTP route; it is refused and the assigned review keeps its live child. The valid request
// stops that child and appends its release in one flow.
//
// Brief 3 c finding 5 (B19): the group's one child serves every member. Superseding one member
// releases the whole group to the queue at its place; only the superseded member rechecks, and
// the unaffected member is never left Assigned under the dead credential.

const parentKey = TaskKey.make('task:sample')
const first = TaskKey.make('task:first')
const other = TaskKey.make('task:other')
const peer = TaskKey.make('task:first-peer')
const selected = Schema.decodeUnknownSync(Direction)({
  _tag: 'Direction', name: 'Write a document', summary: 'Show the evidence',
  text: 'A direction with a scoped rule.',
  source: { _tag: 'Company', repository: 'https://example.test/directions', commit: 'a'.repeat(40), folder: 'docs' },
  stages: [{ name: 'Write', role: host.key, work: 'Write the document.', where: { _tag: 'Project' } }],
  standards: [],
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, goal: 'Complete the part.', role: host.key,
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})
// The same project with a launch the test can really spawn: the recovery below must start a
// fresh review child through the provider, not just rewrite a record.
const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })
const shellProjectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, selected)
  return (yield* startWork(journal, active)).state
})
// A hosted review needs the reviewer's staff to have no subagents: every 0-slot reviewer's
// rechecks under the same guidance parent form one group served by one fresh child.
const groupProjectFor = (journal: Journal) => Effect.gen(function* () {
  const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: 2 })
  const queueStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:queue', roles: [maker.key], subagents: 0 })
  const pipelineStaff = Schema.decodeUnknownSync(Staff)({ ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: 1 })
  const opened = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, selected)
  return (yield* startWork(journal, active)).state
})
const openParent = (journal: Journal, project: Project, key = parentKey, suffix = '', reviewer = pipeline) =>
  Effect.gen(function* () {
    const { key: draftKey, ...draft } = draftFor(project, key, host, reviewer)
    return (yield* ownerInput(journal, {
      line: 'Task', key: draftKey, read: project.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: {
        why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.',
        parts: [part('first' + suffix), part('second' + suffix)],
      } },
    })).state
  })
const pendingContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, parent = parentKey) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract' as const, promises: promises(String(proposal)), basis: { _tag: 'None' as const } }
    const subject = { _tag: 'Contract' as const, parent }
    const drafted = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff' as const, session })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } },
      { _tag: 'Staff' as const, session })
    const record = submitted.state.proposals.get(proposal)
    if (!record) throw new Error('Missing contract proposal')
    return (yield* assignProposalReview(journal, record, session, submitted.state.read)).state
  })
const reviewContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) => {
  const phase = project.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the contract review')
  return cliProposal(journal, project, {
    read: project.read, line: 'Proposal', key: proposal, move: 'review', input: { facts: evidence('Holds', 'Contract') },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })
}
const approve = (journal: Journal, project: Project, key: string, parent = parentKey) => Effect.gen(function* () {
  const proposal = ProposalKey.make('proposal:' + key)
  const pending = yield* pendingContract(journal, project, proposal, parent)
  return (yield* reviewContract(journal, pending, proposal)).state
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live = session) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: { attempt: 1, summary: 'Checked result', files: [{ path: 'first.txt',
      image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }] },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, live, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key })) }))).state
})
// A run record and pane with the lifetime a fresh review child has.
const launchRun = (dir: string, journal: Journal, path: string, key: string, record: object) => {
  const area = join(dir, '.work', 'project-runs', digest(journal.directory.href + '\0' + path))
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, key + '.json'), JSON.stringify(record))
  const socket = bootstrapSocket(dir)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', socket, ...args])
  for (const name of ['boot-' + key, 'boot-' + session.key.slice('session:'.length)]) {
    if (mux('has-session', '-t', '=' + name).exitCode === 0) continue
    const running = mux('new-session', '-d', '-s', name, 'sleep 90')
    if (running.exitCode !== 0) throw new Error('Could not start the fake pane ' + name)
  }
  return () => mux('kill-server')
}
const runArea = (dir: string, journal: Journal, path: string) =>
  join(dir, '.work', 'project-runs', digest(journal.directory.href + '\0' + path))
const token = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const reviewRun = (run: string, queuedIn: Of<typeof EventNumber>, line: object) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)), queuedIn, line,
})

const acceptThroughHttp = (server: Awaited<ReturnType<typeof startProjectServer>>, token: string,
  body: Readonly<Record<string, unknown>>) => fetch(new URL('api/project/submissions', server.url), {
  method: 'POST',
  headers: { origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

const acceptanceInput = (read: number, proposal: Of<typeof ProposalKey>) => ({
  read, line: 'Proposal', key: proposal, move: 'review', input: { facts: evidence('Holds', 'Contract') },
})

test('a refused real HTTP acceptance stops nothing', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* approve(journal, state, 'v1')
    state = yield* finishPart(journal, state, first)
    state = yield* approve(journal, state, 'v2')
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    state = (yield* startChild(journal, state, first, session, 'Review')).state
    const assigned = state.tasks.get(first)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck')
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContract(journal, state, v3)
    const pending = state.proposals.get(v3)
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the v3 contract review')
    const childRun = '7'.repeat(32)
    const kill = launchRun(directory, journal, path, childRun, reviewRun(childRun, assigned.assignment.queuedIn,
      { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, journal, path, proposalRun, reviewRun(proposalRun, pending.phase.assignment.queuedIn,
      { _tag: 'Proposal', key: pending.key }))
    const server = yield* Effect.promise(() => startProjectServer(directory, { ARISTOTELES_DB: path }, 0))
    try {
      const before = state.read
      const refused = yield* Effect.promise(() =>
        acceptThroughHttp(server, token(proposalRun), acceptanceInput(before - 1, pending.key)))
      expect(refused.status).toBe(409)
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({ code: 'Stale' })
      // Validation ran before any stop: the child and its credential are still live.
      expect(observeBootstrap(directory, childRun)).toBe('live')
      expect(existsSync(join(runArea(directory, journal, path), childRun + '.json'))).toBe(true)
      expect(yield* journal.eventsAfter(before)).toEqual([])
      const view = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))
      expect(view?.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    } finally { server.stop(); kill() }
  })))), 60_000)

test('a valid real HTTP acceptance stops the recheck child and releases it in one flow', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    let state = yield* projectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* approve(journal, state, 'v1')
    state = yield* finishPart(journal, state, first)
    state = yield* approve(journal, state, 'v2')
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    state = (yield* startChild(journal, state, first, session, 'Review')).state
    const assigned = state.tasks.get(first)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck')
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContract(journal, state, v3)
    const pending = state.proposals.get(v3)
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the v3 contract review')
    const childRun = '7'.repeat(32)
    const kill = launchRun(directory, journal, path, childRun, reviewRun(childRun, assigned.assignment.queuedIn,
      { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, journal, path, proposalRun, reviewRun(proposalRun, pending.phase.assignment.queuedIn,
      { _tag: 'Proposal', key: pending.key }))
    const server = yield* Effect.promise(() => startProjectServer(directory, { ARISTOTELES_DB: path }, 0))
    try {
      const before = state.read
      const accepted = yield* Effect.promise(() =>
        acceptThroughHttp(server, token(proposalRun), acceptanceInput(before, pending.key)))
      expect(accepted.status).toBe(200)
      // The child process ended before the append, and its record is gone with it.
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      expect(existsSync(join(runArea(directory, journal, path), childRun + '.json'))).toBe(false)
      const view = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))
      expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
        ['Proposal', 'next'], ['Task', 'release'], ['Task', 'back'],
      ])
      expect(view?.tasks.get(first)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
      expect(view?.sessions.get(session.key)?._tag).toBe('Live')
    } finally { server.stop(); kill() }
  })))), 60_000)

test('a grouped real HTTP acceptance releases every member and rechecks only the superseded', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    let state = yield* groupProjectFor(journal)
    const live = state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the live host session')
    state = yield* openParent(journal, state, parentKey, '', maker)
    state = yield* openParent(journal, state, other, '-peer', maker)
    state = yield* approve(journal, state, 'v1')
    state = yield* approve(journal, state, 'peer-v1', other)
    state = yield* finishPart(journal, state, first, live)
    state = yield* finishPart(journal, state, peer, live)
    state = yield* approve(journal, state, 'v2')
    state = yield* approve(journal, state, 'peer-v2', other)
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    state = (yield* recordTaskCommands(journal, peer, state.read, [])).state
    state = (yield* startChild(journal, state, first, live, 'Review')).state
    // The two rechecks share one guidance parent, so they are one review group with one child.
    const group = state.tasks.get(first)?.phase
    const grouped = state.tasks.get(peer)?.phase
    if (group?._tag !== 'Reviewing' || group.assignment._tag !== 'Assigned' ||
        grouped?._tag !== 'Reviewing' || grouped.assignment._tag !== 'Assigned' ||
        group.assignment.queuedIn !== grouped.assignment.queuedIn)
      throw new Error('Expected the grouped review')
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContract(journal, state, v3)
    const pending = state.proposals.get(v3)
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the v3 contract review')
    const childRun = '7'.repeat(32)
    const kill = launchRun(directory, journal, path, childRun, reviewRun(childRun, group.assignment.queuedIn,
      { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, journal, path, proposalRun, reviewRun(proposalRun, pending.phase.assignment.queuedIn,
      { _tag: 'Proposal', key: pending.key }))
    const server = yield* Effect.promise(() => startProjectServer(directory, { ARISTOTELES_DB: path }, 0))
    try {
      const before = state.read
      const accepted = yield* Effect.promise(() =>
        acceptThroughHttp(server, token(proposalRun), acceptanceInput(before, pending.key)))
      expect(accepted.status).toBe(200)
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      const view = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))
      // The superseded member rechecks; the unaffected member returns to the queue at the
      // group's place and keeps its own basis, never stranded under the stopped child.
      expect(view?.tasks.get(first)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
      expect(view?.tasks.get(peer)?.phase).toMatchObject({
        _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: group.assignment.queuedIn },
      })
      expect(view?.sessions.get(session.key)?._tag).toBe('Live')
      // The queue derives the peer as a fresh dispatchable group at its place.
      expect(hostTaskGroups(view!).some(({ head, members }) =>
        head.key === peer && members.some(({ key }) => key === peer))).toBe(true)
    } finally { server.stop(); kill() }
  })))), 60_000)

test('an acceptance whose append fails gives the stopped review a fresh child', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    const journal = yield* open(path)
    let state = yield* shellProjectFor(journal)
    state = yield* openParent(journal, state)
    state = yield* approve(journal, state, 'v1')
    state = yield* finishPart(journal, state, first)
    state = yield* approve(journal, state, 'v2')
    state = (yield* recordTaskCommands(journal, first, state.read, [])).state
    state = (yield* startChild(journal, state, first, session, 'Review')).state
    const assigned = state.tasks.get(first)?.phase
    if (assigned?._tag !== 'Reviewing' || assigned.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned recheck')
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContract(journal, state, v3)
    const pending = state.proposals.get(v3)
    if (pending?.phase._tag !== 'Reviewing' || pending.phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the v3 contract review')
    const childRun = '7'.repeat(32)
    const kill = launchRun(directory, journal, path, childRun, reviewRun(childRun, assigned.assignment.queuedIn,
      { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, journal, path, proposalRun, reviewRun(proposalRun, pending.phase.assignment.queuedIn,
      { _tag: 'Proposal', key: pending.key }))
    const server = yield* Effect.promise(() => startProjectServer(directory, { ARISTOTELES_DB: path }, 0))
    const db = new Database(path)
    try {
      const before = state.read
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      const failed = yield* Effect.promise(() =>
        acceptThroughHttp(server, token(proposalRun), acceptanceInput(before, pending.key)))
      expect(failed.status).toBe(400)
      // The old child is stopped, the append wrote nothing, and the review still owns a live
      // credential: the failed acceptance is reconciled instead of stranding an Assigned task.
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      expect(yield* journal.eventsAfter(before)).toEqual([])
      const runs = readdirSync(runArea(directory, journal, path)).flatMap((name) => {
        const run = /^([a-f0-9]{32})\.json$/u.exec(name)?.[1]
        return run === undefined ? [] : [{ key: run, record: JSON.parse(
          readFileSync(join(runArea(directory, journal, path), name), 'utf8')) as {
            _tag: string; queuedIn: number; line: { _tag: string; key: string }
          } }]
      }).filter(({ record }) => record._tag === 'Review' && record.line._tag === 'Task')
      expect(runs.map(({ record }) => [record.line.key, record.queuedIn])).toEqual([[first, assigned.assignment.queuedIn]])
      expect(runs[0]!.key).not.toBe(childRun)
      expect(observeBootstrap(directory, runs[0]!.key)).toBe('live')
      const view = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))
      expect(view?.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
      // Once the journal appends again, the same acceptance stops the restored child and lands.
      db.exec('DROP TRIGGER interrupted')
      const retried = yield* Effect.promise(() =>
        acceptThroughHttp(server, token(proposalRun), acceptanceInput(before, pending.key)))
      expect(retried.status).toBe(200)
      expect(observeBootstrap(directory, runs[0]!.key)).toBe('ended')
      const accepted = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0))))
      expect(accepted?.tasks.get(first)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    } finally { db.close(); server.stop(); kill() }
  })))), 60_000)
