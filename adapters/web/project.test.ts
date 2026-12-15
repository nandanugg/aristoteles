// Unit tests of HTTP project submissions and server poll progression for superseding acceptances.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { bootstrapSocket, observeBootstrap } from '../live/bootstrap.ts'
import { Authority, submit } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { mayAssignTaskReview } from '../../core/derived/project/review.ts'
import {
  ContractText, Direction, EventNumber, ProposalKey, ReadPosition, TaskKey, type Of, type Project,
} from '../../core/schema/project.ts'
import { digest, journalGuidance, type Journal } from '../../core/services/project.ts'
import { fold } from '../../core/state/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staffInput, startTestServer, withJournal,
} from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, minorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../src/store/task.probe.ts'

const parentKey = TaskKey.make('task:sample')
const first = TaskKey.make('task:first')
const selected = Schema.decodeUnknownSync(Direction)({
  ...direction,
  ...stagesAndRelations(direction, [{ name: 'Write', role: host.key }]),
  standards: [],
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Write',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state, selected)
})
const openParent = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey, host, pipeline)
  return (yield* ownerInput(journal, {
    line: 'Task', key: draftKey, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Run the independent parts together.',
        reviewFit: 'The handoff fits one review.',
        parts: [part('first'), part('second')],
      },
    },
  })).state
})
const pendingContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract' as const, promises: promises(String(proposal)), basis: { _tag: 'None' as const } }
    const subject = { _tag: 'Contract' as const, parent: parentKey }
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
    read: project.read, line: 'Proposal', key: proposal, move: 'review',
    input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })
}
const approve = (journal: Journal, project: Project, key: string) => Effect.gen(function* () {
  const proposal = ProposalKey.make('proposal:' + key)
  const pending = yield* pendingContract(journal, project, proposal)
  return (yield* reviewContract(journal, pending, proposal)).state
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{
        path: 'first.txt',
        image: { _tag: 'Present' as const, contents: '7\n8' },
        changed: [{ first: 1, last: 1 }],
      }],
    },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, session, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(child.state, { line: 'Task', key })) }))).state
})

const runArea = (dir: string) => join(dir, '.work', 'test', 'project-runs')
const runToken = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const reviewRun = (run: string, queuedIn: Of<typeof EventNumber>, line: object) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(runToken(run)), queuedIn, line,
})
const startFakePanes = (dir: string, names: readonly string[]) => {
  const socket = bootstrapSocket(dir)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', socket, ...args])
  for (const name of names) {
    if (mux('has-session', '-t', '=' + name).exitCode === 0) continue
    const running = mux('new-session', '-d', '-s', name, 'sleep 90')
    if (running.exitCode !== 0) throw new Error('Could not start the fake pane ' + name)
  }
  return () => { mux('kill-server') }
}
const launchRun = (dir: string, key: string, record: object) => {
  const area = runArea(dir)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, key + '.json'), JSON.stringify(record))
  return startFakePanes(dir, ['boot-' + key, 'boot-' + session.key.slice('session:'.length)])
}
const acceptThroughHttp = (
  server: Awaited<ReturnType<typeof startTestServer>>, token: string, body: Readonly<Record<string, unknown>>,
) => fetch(new URL('api/project/submissions', server.url), {
  method: 'POST',
  headers: { origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})
const acceptanceInput = (read: number, proposal: Of<typeof ProposalKey>) => ({
  read, line: 'Proposal', key: proposal, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
})
const until = (journal: Journal, pick: (project: Project) => boolean) => Effect.gen(function* () {
  for (let index = 0; index < 80; index++) {
    const project = yield* readOpenProject(journal)
    if (pick(project)) return project
    yield* Effect.promise(() => Bun.sleep(50))
  }
  throw new Error('Timed out waiting for the server poll')
})

const assignedRecheckWithPendingV3 = (journal: Journal) => Effect.gen(function* () {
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
  return {
    state,
    assignedQueuedIn: assigned.assignment.queuedIn,
    pendingKey: pending.key,
    pendingQueuedIn: pending.phase.assignment.queuedIn,
  }
})

test('a stale superseding acceptance submitted through HTTP returns 409 Stale without stopping the recheck child, deleting its run record, or appending events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const { state, assignedQueuedIn, pendingKey, pendingQueuedIn } = yield* assignedRecheckWithPendingV3(journal)
    const childRun = '7'.repeat(32)
    const kill = launchRun(directory, childRun, reviewRun(childRun, assignedQueuedIn, { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, proposalRun, reviewRun(proposalRun, pendingQueuedIn, { _tag: 'Proposal', key: pendingKey }))
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    try {
      const before = state.read
      const refused = yield* Effect.promise(() =>
        acceptThroughHttp(server, runToken(proposalRun), acceptanceInput(before - 1, pendingKey)))
      expect(refused.status).toBe(409)
      expect(yield* Effect.promise(() => refused.json())).toMatchObject({ code: 'Stale' })
      expect(observeBootstrap(directory, childRun)).toBe('live')
      expect(existsSync(join(runArea(directory), childRun + '.json'))).toBe(true)
      expect(yield* journal.eventsAfter(before)).toEqual([])
      const view = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
      expect(view?.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    } finally { server.stop(); kill() }
  })))), 60_000)

test('a valid superseding acceptance submitted through HTTP stops the assigned recheck child, removes its run record, leaves the staff session live, and appends Proposal.next, Task.release, and Task.recheck', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const { state, assignedQueuedIn, pendingKey, pendingQueuedIn } = yield* assignedRecheckWithPendingV3(journal)
    const childRun = '7'.repeat(32)
    const kill = launchRun(directory, childRun, reviewRun(childRun, assignedQueuedIn, { _tag: 'Task', key: first }))
    const proposalRun = '9'.repeat(32)
    launchRun(directory, proposalRun, reviewRun(proposalRun, pendingQueuedIn, { _tag: 'Proposal', key: pendingKey }))
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    try {
      const before = state.read
      const accepted = yield* Effect.promise(() =>
        acceptThroughHttp(server, runToken(proposalRun), acceptanceInput(before, pendingKey)))
      expect(accepted.status).toBe(200)
      const payload = (yield* Effect.promise(() => accepted.json())) as { events: readonly { line: string; move: string }[] }
      expect(payload.events.map((event) => [event.line, event.move])).toEqual([
        ['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck'],
      ])
      expect(observeBootstrap(directory, childRun)).toBe('ended')
      expect(existsSync(join(runArea(directory), childRun + '.json'))).toBe(false)
      expect((yield* journal.eventsAfter(before)).slice(0, 3).map((event) => [event.line, event.move])).toEqual([
        ['Proposal', 'next'], ['Task', 'release'], ['Task', 'recheck'],
      ])
      expect((yield* readOpenProject(journal)).sessions.get(session.key)?._tag).toBe('Live')
    } finally { server.stop(); kill() }
  })))), 60_000)

test('the server poll advances a prompt-only replacement recheck to Reviewing Waiting with empty outcomes so mayAssignTaskReview admits it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const journal = yield* open(path)
    const { state, pendingKey } = yield* assignedRecheckWithPendingV3(journal)
    const superseded = (yield* reviewContract(journal, state, pendingKey)).state
    expect(superseded.tasks.get(first)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    const kill = startFakePanes(directory, ['boot-' + session.key.slice('session:'.length)])
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    try {
      const before = superseded.read
      const view = yield* until(journal, (project) => project.tasks.get(first)?.phase._tag === 'Reviewing')
      expect(view.tasks.get(first)?.phase).toMatchObject({
        _tag: 'Reviewing', basis: { _tag: 'Recheck' }, assignment: { _tag: 'Waiting' }, outcomes: [],
      })
      expect((yield* journal.eventsAfter(before)).map((event) => [event.line, event.move])).toEqual([['Task', 'next']])
      expect(Result.isSuccess(mayAssignTaskReview(view, view.tasks.get(first)!, session))).toBe(true)
    } finally { server.stop(); kill() }
  })))), 60_000)
