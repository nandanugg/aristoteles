import { Database } from 'bun:sqlite'
import { journalGuidance } from '../../../services/project.ts'
import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { projectReportCommand } from '../../../../adapters/cli/commands/project.ts'
import { runProjectCli } from '../../../../adapters/cli/project.ts'
import {
  Direction, DirectionVersion, ReadPosition, SubagentCount, TaskKey, acceptedVersion, taskPromptCriteria,
  type LiveSession, type Of, type Project, type StaffingPlan,
  Staff } from '../../../schema/project.ts'
import { digest, type Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { recheckUnaffected } from '../guidance-changes.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal, startTestServer } from '../../../../src/store/project.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { maker } from '../../../../src/store/staff-session.probe.ts'
import {
  acceptDirection, activateTasks, draftFor, promptDirection, resultInput, reviewAs, taskKey, toWorking,
} from '../../../../src/store/task.probe.ts'
import { runTaskCommands } from '../../../effects/project-commands.ts'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'

type Key = Of<typeof TaskKey>
const first = TaskKey.make('task:l2-first')
const second = TaskKey.make('task:l2-second')
const line = (key: Key) => ({ line: 'Task', key } as const)

const observedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const markerDirection = (text = 'Use clear wording.'): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: [{ ...standard.rules[0]!, brief: text }, observedRule],
  })),
})

const part = (task: Key, after: readonly Key[] = [], stage = 'Write') => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', stage,
  order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const },
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const },
  why: 'This part fits one attempt.',
})
const split = (...parts: ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const image = (contents: string, changed: number, path: string) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const quote = (line: number, contents: string, path = 'plan.txt') => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})

const begin = (journal: Journal, project: Project, key: Key, live: LiveSession = session) =>
  staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} }, live)
const report = (journal: Journal, project: Project, key: Key, file: ReturnType<typeof image>, attempt: number, live = session) =>
  staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {
    attempt, answer: 'Observed the artifact', files: [file],
  } }, live)

// Work the row, then observe its command rule at the given live marker value.
const workPart = (journal: Journal, project: Project, key: Key, marker: string, live: LiveSession = session) => Effect.gen(function* () {
  const started = project.tasks.get(key)?.phase?._tag === 'Working' ? project : (yield* begin(journal, project, key, live)).state
  const phase = started.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the work to be running')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, key + '.txt'), '7')
  writeFileSync(join(directory, 'marker'), marker)
  yield* report(journal, started, key, image('7', 1, key + '.txt'), Number(phase.attempt.number), live)
  return (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
})

// The normal command path drives a committed parent to its review: it observes the
// collected whole at its own moment, never a part's older capture (B15).
const observe = (journal: Journal, key: Key) =>
  Effect.map(runTaskCommands(journal, key, liveTaskCommands(fileURLToPath(journal.directory))),
    ({ state }) => state)

const factsFor = (project: Project, key: Key, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence,
  })),
  findings: [],
})
const assigned = (journal: Journal, project: Project, key: Key, live: LiveSession = session) =>
  Effect.map(startChild(journal, project, key, live, 'Review'), ({ state }) => state)
const reviewed = (journal: Journal, project: Project, key: Key, facts: unknown) =>
  submit(journal, { ...line(key), read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, line(key))) }),
  )
const recorded = (project: Project, key: Key) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected a captured command outcome')
  return phase.outcomes[0]
}
const doneRecorded = (project: Project, key: Key) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Done' || !phase.outcomes[0]) throw new Error('Expected a recorded outcome in Done')
  return phase.outcomes[0]
}
const reviewGroup = (
  journal: Journal, project: Project, head: Key, live: LiveSession,
  members: readonly { task: Key; facts: unknown }[],
) => {
  const phase = project.tasks.get(head)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected the group review')
  const actor = { _tag: 'Review', session: live, ...line(head), queuedIn: phase.assignment.queuedIn } as const
  return Effect.map(submit(journal, { read: project.read, ...line(head), move: 'review', input: { members } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(actor) })), (committed) => committed.state)
}

const latestAccepted = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}
const outcomeText = (outcome: { criterion: { readonly _tag: string; readonly text?: string; readonly brief?: string } }) =>
  String(outcome.criterion._tag === 'Contract' ? outcome.criterion.text : outcome.criterion.brief)

const openParts = (journal: Journal, value: Direction, parts = [part(first), part(second)]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, value))).state
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...line(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(...parts),
  } })
  return { root: key, state: root.state }
})

// A parent whose tier carries command rules sits at depth 3: direction (root) → standard
// (depth 2) → rule (depth 3). Its direct parts are leaves one level below.
const nestedParent = TaskKey.make('task:l2-nested-parent')
const nestedStandard = TaskKey.make('task:l2-nested-standard')
const openNested = (journal: Journal, value: Direction, parts = [part(first), part(second)]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, value))).state
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, { ...line(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(nestedStandard)),
  } })).state
  state = (yield* staffInput(journal, { ...line(nestedStandard), read: state.read, move: 'split',
    input: split(part(nestedParent)) })).state
  state = (yield* staffInput(journal, { ...line(nestedParent), read: state.read, move: 'split',
    input: split(...parts) })).state
  return { root: key, parent: nestedParent, state }
})

// A hosted reviewer (no subagents of its own) groups the waiting reviews of one direction.
const hostStaff = Schema.decodeUnknownSync(Staff)({ ...staff, roles: [host.key], subagents: { _tag: 'Present', count: SubagentCount.make(2), model: staff.model, roles: [host.key] } })
const hostedReviewer = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
})
const pipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: SubagentCount.make(1), model: staff.model, roles: [pipeline.key] },
})
const hostedPlan: StaffingPlan = {
  staff: new Map([[hostStaff.key, hostStaff], [hostedReviewer.key, hostedReviewer], [pipelineStaff.key, pipelineStaff]]),
  subscriptions: new Map([[subscription.key, subscription]]),
}
const hostedDirection: Direction = Schema.decodeUnknownSync(Direction)({
  ...markerDirection(),
  ...stagesAndRelations(markerDirection(), [1, 2, 3].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const openHosted = (journal: Journal) => Effect.gen(function* () {
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, hostedPlan)
  const active = (yield* startWork(journal, yield* activateTasks(journal, staffed, hostedDirection))).state
  const live = active.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected the bound host session')
  const { key, ...draft } = draftFor(active, undefined, host, maker)
  const reviewer = (item: ReturnType<typeof part>) => ({ ...item, reviewer: maker.key })
  const root = yield* ownerInput(journal, { ...line(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(reviewer(part(first, [], 'Stage 1')), reviewer(part(second, [], 'Stage 1'))),
  } })
  return { root: key, state: root.state, live }
})

// B12: a named part's break resolves its evidence to that part's exact result or an
// observation recorded for that review and part. A grouped review keeps that scope per member.
test('a grouped review reads each member’s own recorded observation', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHosted(journal)
    let state = yield* workPart(journal, opened.state, first, '3', opened.live)
    state = yield* workPart(journal, state, second, '5', opened.live)
    const firstSeen = recorded(state, first).evidence
    const secondSeen = recorded(state, second).evidence
    expect(firstSeen).not.toEqual(secondSeen)
    state = (yield* startChild(journal, state, first, opened.live, 'Review')).state
    for (const key of [first, second])
      expect(state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })

    // A copy of the other member's observation proves nothing for this member.
    const copied = yield* Effect.result(reviewGroup(journal, state, first, opened.live, [
      { task: first, facts: factsFor(state, first, secondSeen) },
      { task: second, facts: factsFor(state, second, secondSeen) },
    ]))
    expect(copied).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])

    const done = yield* reviewGroup(journal, state, first, opened.live, [
      { task: first, facts: factsFor(state, first, firstSeen) },
      { task: second, facts: factsFor(state, second, secondSeen) },
    ])
    expect(done.tasks.get(first)?.phase._tag).toBe('Done')
    expect(done.tasks.get(second)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))), 30_000)

// B15: a parent re-observes the collected whole at its own review moment. A part's older
// capture is not this review's evidence, and a break names the part it returns.
test('a parent break cites this review’s observation and returns the named part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const directory = fileURLToPath(journal.directory)
    const opened = yield* openNested(journal, markerDirection())
    let state = yield* workPart(journal, opened.state, first, '3')
    state = yield* workPart(journal, state, second, '5')
    const firstSeen = recorded(state, first).evidence
    const older = recorded(state, second).evidence
    state = (yield* reviewed(journal, yield* assigned(journal, state, first), first,
      factsFor(state, first, firstSeen))).state
    state = (yield* reviewed(journal, yield* assigned(journal, state, second), second,
      factsFor(state, second, older))).state
    // The parts' Done results collect into the parent's own review, which runs its command.
    expect(state.tasks.get(opened.parent)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    // The parent re-observes the marker its second part observed, so the fresh capture is
    // bound to that part's own review bytes (C7).
    writeFileSync(join(directory, 'marker'), '5')
    state = yield* observe(journal, opened.parent)
    expect(state.tasks.get(opened.parent)?.phase).toMatchObject({ _tag: 'Reviewing' })
    const seen = recorded(state, opened.parent).evidence
    expect(seen.observed).toMatchObject({ _tag: 'CommandOutput', exit: 0, stdout: '5' })
    const source = { _tag: 'Part' as const, task: second, doneIn: state.tasks.get(second)!.changedIn }
    const root = yield* assigned(journal, state, opened.parent)
    // An observation no review recorded cannot prove a break.
    const invented = { source: { _tag: 'None' as const }, observed: {
      _tag: 'CommandOutput' as const, command: observedRule.verification, exit: 0, stdout: '9', stderr: '',
    } }
    const refused = yield* Effect.result(reviewed(journal, root, opened.parent, factsFor(root, opened.parent, invented, 'Breaks')))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(root.read)).toEqual([])
    // Another part's capture is not this part's observation.
    const reused = { ...doneRecorded(state, first).evidence, source }
    expect(yield* Effect.result(reviewed(journal, root, opened.parent, factsFor(root, opened.parent, reused, 'Breaks'))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(root.read)).toEqual([])

    const returned = yield* reviewed(journal, root, opened.parent, factsFor(root, opened.parent,
      { ...seen, source }, 'Breaks'))
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[second, 'Done', 'back']])
    expect(returned.state.tasks.get(first)?.phase._tag).toBe('Done')
    expect(returned.state.tasks.get(second)?.phase._tag).not.toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))), 30_000)

// Finding 2/B12: identical outputs are told apart by the part the break names, not by
// payload equality. A name is required; the bytes are still this parent review's own.
test('a parent break names the part behind a shared command output', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openNested(journal, markerDirection())
    let state = yield* workPart(journal, opened.state, first, '3')
    state = yield* workPart(journal, state, second, '3')
    const seen = recorded(state, first).evidence
    expect(seen).toEqual(recorded(state, second).evidence)
    state = (yield* reviewed(journal, yield* assigned(journal, state, first), first,
      factsFor(state, first, seen))).state
    state = (yield* reviewed(journal, yield* assigned(journal, state, second), second,
      factsFor(state, second, seen))).state
    state = yield* observe(journal, opened.parent)
    const observed = recorded(state, opened.parent).evidence
    expect(observed).toEqual(seen)
    const root = yield* assigned(journal, state, opened.parent)
    // Neither payload nor sibling order can choose: an unnamed shared output is refused.
    const bare = yield* Effect.result(reviewed(journal, root, opened.parent, factsFor(root, opened.parent, observed, 'Breaks')))
    expect(bare).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(root.read)).toEqual([])
    // The named part decides, and the submission carries its exact Done reference.
    const named = { ...observed, source: { _tag: 'Part', task: first, doneIn: state.tasks.get(first)!.changedIn } }
    const returned = yield* reviewed(journal, root, opened.parent, factsFor(root, opened.parent, named, 'Breaks'))
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[first, 'Done', 'back']])
    expect(returned.state.tasks.get(second)?.phase._tag).toBe('Done')
  })))), 30_000)

// B15/C7: observation evidence is a receipt of its moment. A parent break cites only the
// capture this review took, and it returns only the part whose own review captured those
// bytes; fresh bytes and a sibling's capture prove nothing.
test('a parent break cites only this review’s capture', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const directory = fileURLToPath(journal.directory)
    const opened = yield* openNested(journal, markerDirection())
    let state = yield* workPart(journal, opened.state, first, '3')
    state = yield* workPart(journal, state, second, '5')
    const firstSeen = recorded(state, first).evidence
    const secondSeen = recorded(state, second).evidence
    state = (yield* reviewed(journal, yield* assigned(journal, state, first), first,
      factsFor(state, first, firstSeen))).state
    state = (yield* reviewed(journal, yield* assigned(journal, state, second), second,
      factsFor(state, second, secondSeen))).state
    // The parent re-observes the marker its first part observed.
    writeFileSync(join(directory, 'marker'), '3')
    state = yield* observe(journal, opened.parent)
    const seen = recorded(state, opened.parent).evidence
    const root = yield* assigned(journal, state, opened.parent)
    const source = { _tag: 'Part' as const, task: first, doneIn: state.tasks.get(first)!.changedIn }
    // Fresh bytes from the same command are not this review's capture.
    const fresh = { ...seen, source, observed: { ...seen.observed, stdout: '9' } }
    expect(yield* Effect.result(reviewed(journal, root, opened.parent,
      factsFor(root, opened.parent, fresh, 'Breaks'))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(root.read)).toEqual([])
    // A sibling's capture is not this part's observation.
    const older = { ...secondSeen, source }
    expect(yield* Effect.result(reviewed(journal, root, opened.parent,
      factsFor(root, opened.parent, older, 'Breaks'))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(root.read)).toEqual([])
    // The capture this review took proves the break and returns the named part.
    const returned = yield* reviewed(journal, root, opened.parent,
      factsFor(root, opened.parent, { ...seen, source }, 'Breaks'))
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[first, 'Done', 'back']])
  })))), 30_000)

// B15/C7 through the shipped transports: the parent observes its collected whole through the
// CLI poll, then the served review route refuses an unnamed, forged or sibling capture and
// accepts this review's own observation only when it repeats the named part's review bytes.
// A real tmux-backed review credential, no injected authority.
test('the shipped review route takes only the parent review’s own capture', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const prepared = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openNested(journal, markerDirection())
    let state = yield* workPart(journal, opened.state, first, '3')
    state = yield* workPart(journal, state, second, '5')
    const firstSeen = recorded(state, first).evidence
    const secondSeen = recorded(state, second).evidence
    state = (yield* reviewed(journal, yield* assigned(journal, state, first), first,
      factsFor(state, first, firstSeen))).state
    state = (yield* reviewed(journal, yield* assigned(journal, state, second), second,
      factsFor(state, second, secondSeen))).state
    expect(state.tasks.get(opened.parent)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    // The owner's shipped wait drives the parent's own command observation. It repeats the
    // first part's marker so the fresh capture is bound to that part (C7).
    writeFileSync(join(dir, 'marker'), '3')
    const status = yield* Effect.promise(() => runProjectCli(['wait', '--noguide'], {
      cwd: dir, isTTY: true, env: { ...process.env },
      out: () => {}, err: () => {},
    }))
    expect(status).toBe(0)
    const waiting = yield* readOpenProject(journal)
    expect(waiting.tasks.get(opened.parent)?.phase).toMatchObject({ _tag: 'Reviewing' })
    const root = yield* assigned(journal, waiting, opened.parent)
    const phase = root.tasks.get(opened.parent)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned' || !phase.outcomes[0])
      throw new Error('Expected the parent review')
    const seen = phase.outcomes[0].evidence
    expect(seen).toEqual(firstSeen)
    const source = { _tag: 'Part' as const, task: first, doneIn: root.tasks.get(first)!.changedIn }
    return {
      directory: journal.directory.href, key: opened.parent, read: root.read, queuedIn: phase.assignment.queuedIn,
      unnamed: factsFor(root, opened.parent, seen, 'Breaks'),
      older: factsFor(root, opened.parent, { ...secondSeen, source }, 'Breaks'),
      forged: factsFor(root, opened.parent, { ...seen, source, observed: { ...seen.observed, stdout: '9' } }, 'Breaks'),
      exact: factsFor(root, opened.parent, { ...seen, source }, 'Breaks'),
    }
  })))
  const runKey = session.key.slice('session:'.length)
  const token = 'run.' + runKey + '.' + '3'.repeat(64)
  const area = join(dir, '.work', 'test', 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token),
    queuedIn: prepared.queuedIn, line: { _tag: 'Task', key: prepared.key },
  }))
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  const post = (facts: unknown) => fetch(new URL('api/project/submissions', server.url), {
    method: 'POST',
    headers: { origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ read: prepared.read, line: 'Task', key: prepared.key, move: 'review', input: { facts } }),
  })
  try {
    // A parent capture without its part is not a return; equal bytes never choose a part.
    expect((await post(prepared.unnamed)).status).toBe(400)
    // The part's older capture is another review's moment.
    expect((await post(prepared.older)).status).toBe(400)
    // New bytes under this review's command are not its capture either.
    expect((await post(prepared.forged)).status).toBe(400)
    let after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.read).toBe(prepared.read)
    // This review's own capture, naming the part, is accepted and returns it.
    expect((await post(prepared.exact)).status).toBe(200)
    after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    expect(after.tasks.get(first)?.phase._tag).not.toBe('Done')
  } finally {
    server.stop()
    mux('kill-server')
  }
}), 30_000)

// B15: observation evidence is a receipt of its moment. The verdict stays available with the
// exact output it read; a later read cannot fabricate a fresh observation (drift of a live
// artifact after the observation is the app's, B12).
test('a command outcome is the receipt of its moment, never a fresh claim', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, markerDirection())
    yield* staffInput(journal, resultInput(working.state.read))
    const ready = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const observed = recorded(ready, taskKey).evidence
    expect(observed.observed).toMatchObject({ _tag: 'CommandOutput', stdout: '3' })
    writeFileSync(join(directory, 'marker'), '1')

    const reviewer = yield* assigned(journal, ready, taskKey)
    const refused = yield* Effect.result(reviewed(journal, reviewer, taskKey,
      factsFor(reviewer, taskKey, { ...observed, observed: { ...observed.observed, stdout: '1' } })))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])

    const done = yield* reviewed(journal, reviewer, taskKey, factsFor(reviewer, taskKey, observed))
    const phase = done.state.tasks.get(taskKey)?.phase
    expect(phase).toMatchObject({ _tag: 'Done' })
    if (phase?._tag !== 'Done') throw new Error('Expected Done')
    expect(phase.outcomes[0]?.evidence).toEqual(observed)
    expect(readFileSync(join(directory, 'marker'), 'utf8')).toBe('1')
  })))), 30_000)

// B18/B15: the recheck plan is computed once. A file quote keeps the pinned image; a command
// observation is a receipt of its moment and is not listed as an unaffected outcome.
test('a recheck keeps file outcomes and re-observes command outcomes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'output'), '7')
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, markerDirection())
    yield* staffInput(journal, resultInput(working.state.read))
    const ready = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const quoteOfOutput = quote(1, '7', 'output')
    const done = yield* reviewed(journal, yield* assigned(journal, ready, taskKey), taskKey,
      factsFor(ready, taskKey, quoteOfOutput))
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')

    const accepted = yield* acceptDirection(journal, done.state, markerDirection('Use clearer wording.'),
      latestAccepted(done.state))
    const phase = accepted.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck plan')
    expect(phase.basis.changed.some((criterion) =>
      criterion._tag === 'Rule' && criterion.brief === 'Use clearer wording.')).toBe(true)
    const unaffected = recheckUnaffected(accepted, accepted.tasks.get(taskKey)!, phase.basis)
    expect(unaffected.some((outcome) => outcome.evidence.observed._tag === 'CommandOutput')).toBe(false)
    expect(unaffected.some((outcome) => outcome.evidence.observed._tag === 'Quote')).toBe(true)
    expect(unaffected.map(outcomeText)).not.toContain('Observe the live artifact.')
  })))), 30_000)

// B15/finding 12: reuse requires the exact consumed basis. A later result whose image does not
// match the earlier result outside its own changed lines proves nothing and is reviewed again.
test('a later serial result that did not read the repaired image is returned for review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openParts(journal, promptDirection, [part(first), part(second, [first])])
    const finish = (project: Project, key: Key, file: ReturnType<typeof image>, evidence: unknown) => Effect.gen(function* () {
      const working = project.tasks.get(key)?.phase?._tag === 'Working' ? project : (yield* begin(journal, project, key)).state
      const phase = working.tasks.get(key)?.phase
      if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
      const written = (yield* report(journal, working, key, file, Number(phase.attempt.number))).state
      const ready = (yield* recordTaskCommands(journal, key, written.read, [])).state
      return yield* reviewed(journal, yield* assigned(journal, ready, key), key, factsFor(ready, key, evidence))
    })
    const a = yield* finish(opened.state, first, image('A1\nFACT\nC1', 3, 'plan.txt'), quote(3, 'C1'))
    const firstReference = { task: first, doneIn: a.event.number }
    // The later part reports a line it never declared, so it did not read the earlier image.
    const b = yield* finish(a.state, second, image('B1\nOTHER\nC1', 1, 'plan.txt'), quote(1, 'B1'))
    const reviewer = yield* assigned(journal, b.state, opened.root)
    const returned = yield* reviewed(journal, reviewer, opened.root, {
      outcomes: taskPromptCriteria(reviewer, reviewer.tasks.get(opened.root)!).map((criterion) => ({
        _tag: 'Breaks' as const,
        ...(criterion._tag === 'Rule' ? { criterion } : { criterion }),
        evidence: { ...quote(3, 'C1'), source: { _tag: 'Part', ...firstReference } },
      })),
      findings: [],
    })
    const repaired = yield* finish(returned.state, first, image('A1\nFACT\nC1repair', 3, 'plan.txt'), quote(3, 'C1repair'))
    expect(repaired.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toContainEqual([second, 'Done', 'back'])
    const back = repaired.following.find((event) => event.line === 'Task' && event.key === second)
    expect(back?.line === 'Task' && back.from === 'Done' && back.move === 'back' && back.input)
      .toMatchObject({ _tag: 'Reuse', repaired: first })
  })))), 30_000)

// Finding 1: a result is attempt + summary + the review's command observations. Files may
// be omitted; the file check applies only to an image that was reported.
test('a fileless result enters ordinary review and its command observations prove it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, markerDirection())
    const reported = yield* staffInput(journal, { ...line(taskKey), read: working.state.read, move: 'next',
      input: { attempt: 1, answer: 'VM a has 3 cores.' } })
    expect(reported.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', result: { _tag: 'Attempt', files: [], answer: 'VM a has 3 cores.' },
    })
    const ready = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const seen = recorded(ready, taskKey).evidence
    expect(seen.observed).toMatchObject({ _tag: 'CommandOutput', stdout: '3' })
    const done = yield* reviewed(journal, yield* assigned(journal, ready, taskKey), taskKey, factsFor(ready, taskKey, seen))
    expect(done.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
  })))), 30_000)

// Finding 1, CLI path: the trigger is the reported result, never the presence of `files`.
test('work report without a files field triggers its command rules', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, markerDirection())
    yield* projectReportCommand(journal, String(taskKey), working.state.read,
      'attempt: 1\nanswer: VM a has 3 cores.\n', liveTaskCommands(directory)).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session } as const) }))
    const after = yield* readOpenProject(journal)
    const phase = after.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Reviewing') throw new Error('Expected the report’s commands to open the review')
    expect(phase.outcomes[0]?.evidence).toMatchObject({ observed: { _tag: 'CommandOutput', stdout: '3' } })
  })))), 30_000)

// Finding 11: a capture is a receipt of the image it observed. Reusing it after the workspace
// changed is Stale, not a pass.
test('a reused capture is refused when the workspace image changed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    writeFileSync(join(directory, 'marker'), '3')
    writeFileSync(join(directory, 'plan.txt'), '7\n8')
    const journal = yield* open(path)
    const working = yield* toWorking(journal, markerDirection())
    const commands = liveTaskCommands(directory)
    const reported = (yield* staffInput(journal, { ...line(taskKey), read: working.state.read, move: 'next',
      input: { attempt: 1, answer: 'Checked the artifact', files: [image('7\n8', 1, 'plan.txt')] } })).state
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, commands)))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      db.exec('DROP TRIGGER interrupted')
      expect(yield* journal.eventsAfter(reported.read)).toEqual([])
      writeFileSync(join(directory, 'plan.txt'), 'different')
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, commands)))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
      expect(yield* journal.eventsAfter(reported.read)).toEqual([])
    } finally { db.close() }
  })))), 30_000)

const finishFileless = (journal: Journal, project: Project, key: Key, marker = '3') => Effect.gen(function* () {
  const written = project.tasks.get(key)?.phase?._tag === 'Working' ? project : (yield* begin(journal, project, key)).state
  const phase = written.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, 'marker'), marker)
  yield* staffInput(journal, { ...line(key), read: written.read, move: 'next',
    input: { attempt: Number(phase.attempt.number), answer: 'Observed the artifact' } })
  const ready = (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
  const seen = recorded(ready, key).evidence
  return yield* reviewed(journal, yield* assigned(journal, ready, key), key, factsFor(ready, key, seen))
})

// Finding 12: a later serial result with no files and only command evidence proves nothing
// about the repaired prerequisite, so it is returned for review.
test('a fileless later serial result is returned for review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openNested(journal, markerDirection(), [part(first), part(second, [first])])
    const a = yield* finishFileless(journal, opened.state, first)
    expect(a.state.tasks.get(first)?.phase._tag).toBe('Done')
    const b = yield* finishFileless(journal, a.state, second, '5')
    expect(b.state.tasks.get(second)?.phase._tag).toBe('Done')
    // The parent re-observes part A's marker before its review, so the fresh whole capture is
    // bound to the fileless prerequisite's own review bytes (B15/C7).
    writeFileSync(join(fileURLToPath(journal.directory), 'marker'), '3')
    const observed = yield* observe(journal, opened.parent)
    const seen = recorded(observed, opened.parent).evidence
    const reviewer = yield* assigned(journal, observed, opened.parent)
    // The break cites this parent review's observation and names the fileless part A it
    // returns; a sibling's older capture would name B and is not this review's evidence.
    const returned = yield* reviewed(journal, reviewer, opened.parent,
      factsFor(reviewer, opened.parent,
        { ...seen, source: { _tag: 'Part', task: first, doneIn: observed.tasks.get(first)!.changedIn } },
        'Breaks'))
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toContainEqual([first, 'Done', 'back'])
    const repaired = yield* finishFileless(journal, returned.state, first)
    const back = repaired.following.find((event) => event.line === 'Task' && event.key === second)
    expect(back?.line === 'Task' && back.from === 'Done' && back.move === 'back' && back.input)
      .toMatchObject({ _tag: 'Reuse', repaired: first })
  })))), 30_000)

// B15: a fileless part's break cites this parent review's observation, never a sibling's
// older copy or bytes no capture took.
test('a parent breaks a fileless part on this review’s observation', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openNested(journal, markerDirection())
    let state = (yield* finishFileless(journal, opened.state, first)).state
    state = (yield* finishFileless(journal, state, second, '5')).state
    // The parent re-observes the fileless first part's marker.
    writeFileSync(join(fileURLToPath(journal.directory), 'marker'), '3')
    const observed = yield* observe(journal, opened.parent)
    const seen = recorded(observed, opened.parent).evidence
    const reviewing = yield* assigned(journal, observed, opened.parent)
    // An observation no review recorded cannot prove a break.
    const invented = { source: { _tag: 'None' as const }, observed: {
      _tag: 'CommandOutput' as const, command: observedRule.verification, exit: 0, stdout: '9', stderr: '',
    } }
    const refused = yield* Effect.result(reviewed(journal, reviewing, opened.parent,
      factsFor(reviewing, opened.parent, invented, 'Breaks')))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewing.read)).toEqual([])
    // A sibling's capture is not this part's observation.
    const older = { ...doneRecorded(observed, second).evidence,
      source: { _tag: 'Part', task: first, doneIn: observed.tasks.get(first)!.changedIn } }
    expect(yield* Effect.result(reviewed(journal, reviewing, opened.parent,
      factsFor(reviewing, opened.parent, older, 'Breaks'))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(reviewing.read)).toEqual([])
    const returned = yield* reviewed(journal, reviewing, opened.parent,
      factsFor(reviewing, opened.parent,
        { ...seen, source: { _tag: 'Part', task: first, doneIn: observed.tasks.get(first)!.changedIn } }, 'Breaks'))
    expect(returned.following.map((event) => event.line === 'Task' && [event.key, event.from, event.move]))
      .toEqual([[first, 'Done', 'back']])
  })))), 30_000)
