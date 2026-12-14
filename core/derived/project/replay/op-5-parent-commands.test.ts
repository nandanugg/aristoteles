import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { runTaskCommands } from '../../../effects/project-commands.ts'
import {
  Direction, EventNumber, ReadPosition, TaskKey, taskPromptCriteria,
  type LiveSession, type Of, type Project,
  Staff } from '../../../schema/project.ts'
import { digest, type Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { bootstrapSocket } from '../../../../adapters/live/bootstrap.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import {
  create, open, ownerInput, session, staff, staffInput, subscription, withJournal, startTestServer } from '../../../../src/store/project.probe.ts'
import { acceptStaffing } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs } from '../../../../src/store/task.probe.ts'

// Brief 5 C1/C2: a parent runs its own command rules at its own review (B15). Its capture
// has no `source` because it belongs to this review, not to a part. A passing capture must
// support the reviewer's `Holds` with no part name, and a failing capture must raise the
// parent as its own breach instead of demanding a part route that cannot exist. Every
// positive move below goes through the served review route with a real launch bearer.

const work = resolve(import.meta.dir, '../../../../bin/work.js')
type Key = Of<typeof TaskKey>
const first = TaskKey.make('task:r5-first')
const second = TaskKey.make('task:r5-second')
const parent = TaskKey.make('task:r5-parent')
const standard = TaskKey.make('task:r5-standard')
const line = (key: Key) => ({ line: 'Task', key } as const)

// The same rule runs at each part's review and at the parent's own review; the marker
// decides whether the parent's observation of the collected whole passes.
const observedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'printf "x\\n" >> runs; cat marker; test "$(cat marker)" != bad' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const markerDirection = (): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((value) => ({
    ...value, rules: [{ ...value.rules[0]! }, observedRule],
  })),
})
const part = (task: Key) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', stage: 'Write',
  reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const split = (...parts: ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const image = (contents: string, changed: number, path: string) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const begin = (journal: Journal, project: Project, key: Key, live: LiveSession = session) =>
  staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} }, live)
const report = (journal: Journal, project: Project, key: Key, file: ReturnType<typeof image>, attempt: number) =>
  staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {
    attempt, answer: 'Observed the artifact', files: [file],
  } })
const workPart = (journal: Journal, project: Project, key: Key) => Effect.gen(function* () {
  const started = project.tasks.get(key)?.phase?._tag === 'Working' ? project : (yield* begin(journal, project, key)).state
  const phase = started.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to run')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, key + '.txt'), '7')
  writeFileSync(join(directory, 'marker'), 'ok')
  yield* report(journal, started, key, image('7', 1, key + '.txt'), Number(phase.attempt.number))
  return (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
})
const factsFor = (project: Project, key: Key, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence,
  })),
  findings: [],
})
const assigned = (journal: Journal, project: Project, key: Key) =>
  Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
const reviewed = (journal: Journal, project: Project, key: Key, facts: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, {
    ...line(key), read: project.read, move: 'review', input: { facts },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, line(key), live)) }))
}
const recorded = (project: Project, key: Key) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected a recorded command outcome')
  return phase.outcomes[0]
}
const shellStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: 'sh -c "sleep 90"' })
const nested = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [], shellStaff)
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[shellStaff.key, shellStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = (yield* startWork(journal, yield* activateTasks(journal, staffed, markerDirection()))).state
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, { ...line(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(standard)),
  } })).state
  state = (yield* staffInput(journal, { ...line(standard), read: state.read, move: 'split',
    input: split(part(parent)) })).state
  state = (yield* staffInput(journal, { ...line(parent), read: state.read, move: 'split',
    input: split(part(first), part(second)) })).state
  return state
})
const boot = (dir: string, runKey: string) => {
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 90').exitCode).toBe(0)
  return () => mux('kill-server')
}
const token = (run: string) => 'run.' + run + '.' + '8'.repeat(64)
const runArea = (dir: string, _journal: Journal, _path: string) =>
  join(dir, '.work', 'test', 'project-runs')
const writeRun = (dir: string, journal: Journal, path: string, key: string, record: object) => {
  const area = runArea(dir, journal, path)
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, key + '.json'), JSON.stringify(record))
}
const staffRun = (dir: string, journal: Journal, path: string) => {
  const key = session.key.slice('session:'.length)
  writeRun(dir, journal, path, key, {
    _tag: 'Staff', session: { _tag: 'Session', key: session.key },
    verifier: digest(token(key)), proof: digest('proof'),
  })
  return key
}
const reviewRun = (run: string, queuedIn: Of<typeof EventNumber>, key: Key) => ({
  _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token(run)),
  queuedIn, line: { _tag: 'Task', key },
})
const post = (server: Awaited<ReturnType<typeof startTestServer>>, bearer: string, body: unknown) =>
  fetch(new URL('api/project/submissions', server.url), {
    method: 'POST',
    headers: { origin: server.url.origin, authorization: 'Bearer ' + bearer, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
const viewOf = (path: string) => Effect.gen(function* () {
  const view = yield* Effect.scoped(Effect.flatMap(open(path, 'Read'), (read) => Effect.flatMap(
    read.eventsAfter(ReadPosition.make(0)), (events) => Effect.succeed(fold(events, null, journalGuidance(read).snapshot())))))
  if (Result.isFailure(view) || !view.success) throw new Error('Missing folded project')
  return view.success
})
// Every part is reviewed at its own tier, so the parent reaches its own review moment.
const partsDone = (journal: Journal) => Effect.gen(function* () {
  let state = yield* nested(journal)
  for (const key of [first, second] as const) {
    state = yield* workPart(journal, state, key)
    state = (yield* reviewed(journal, yield* assigned(journal, state, key), key, factsFor(state, key, recorded(state, key).evidence))).state
  }
  return state
})
// The shipped staff wait records the parent's own command outcome; if the shipped poll also
// assigned the review, keep that assignment, otherwise assign it through the same action.
const observeParent = (journal: Journal, dir: string, path: string, state: Project) => Effect.gen(function* () {
  const staffKey = staffRun(dir, journal, path)
  // The staff credential authenticates only while its own bootstrap pane is live.
  const kill = boot(dir, staffKey)
  const waited = Bun.spawnSync([process.execPath, work, 'wait', token(staffKey), '--on=' + state.read, '--noguide'], {
    cwd: dir, env: { ...process.env, WORK_DIR: dir, ARISTOTELES_TOKEN: token(staffKey) },
    timeout: 60_000,
  })
  expect(waited.exitCode).toBe(0)
  const seen = yield* viewOf(path)
  const phase = seen.tasks.get(parent)?.phase
  if (phase?._tag !== 'Reviewing') throw new Error('Expected the parent review')
  const assignedState = phase.assignment._tag === 'Waiting' ? yield* assigned(journal, seen, parent) : seen
  const current = assignedState.tasks.get(parent)?.phase
  if (current?._tag !== 'Reviewing' || current.assignment._tag !== 'Assigned')
    throw new Error('Expected the assigned parent review')
  return { kill, state: assignedState, queuedIn: current.assignment.queuedIn }
})

test('a collected command outcome names the part that captured it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* partsDone(journal)
    const words = projectTaskWords(state, state.tasks.get(parent)!)
    for (const key of [first, second] as const)
      expect(words).toContain(`(source ${key} at ${state.tasks.get(key)!.changedIn})`)
  })))), 180_000)

test('a parent Holds citing its own command capture needs no part name', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* partsDone(journal)
    expect(state.tasks.get(parent)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    writeFileSync(join(dir, 'marker'), '7')
    const seen = yield* observeParent(journal, dir, path, state)
    state = seen.state
    const own = recorded(state, parent).evidence
    expect(own.observed).toMatchObject({ _tag: 'CommandOutput', exit: 0, stdout: '7' })
    const kill = seen.kill
    try {
      const reviewKey = '7'.repeat(32)
      writeRun(dir, journal, path, reviewKey, reviewRun(reviewKey, seen.queuedIn, parent))
      boot(dir, reviewKey)
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      try {
        // The capture belongs to this review and names no part; a claim that holds returns
        // nothing to a part, so the part name is not required.
        const said = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: state.read, ...line(parent), move: 'review',
          input: { facts: factsFor(state, parent, own) },
        }))
        expect(said.status).toBe(200)
        const done = yield* readOpenProject(journal)
        expect(done.tasks.get(parent)?.phase?._tag).toBe('Done')
      } finally { server.stop() }
    } finally { kill() }
  })))), 180_000)

test('a parent whose own command fails raises with that capture instead of 400', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* partsDone(journal)
    expect(state.tasks.get(parent)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    // Both parts observed the marker while it held; the parent's own observation fails.
    writeFileSync(join(dir, 'marker'), 'bad')
    const seen = yield* observeParent(journal, dir, path, state)
    state = seen.state
    const own = recorded(state, parent).evidence
    expect(own.observed).toMatchObject({ _tag: 'CommandOutput', exit: 1, stdout: 'bad' })
    const kill = seen.kill
    try {
      const reviewKey = '6'.repeat(32)
      writeRun(dir, journal, path, reviewKey, reviewRun(reviewKey, seen.queuedIn, parent))
      boot(dir, reviewKey)
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      try {
        // The reviewer's prompt criterion holds on a part's result; the engine's own failing
        // capture is the break. It is the parent's observation, so the review raises.
        const said = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: state.read, ...line(parent), move: 'review',
          input: { facts: factsFor(state, parent, { source: { _tag: 'None' }, observed: {
            _tag: 'Quote', file: first + '.txt', lines: { first: 1, last: 1 }, text: '7' } }) },
        }))
        expect(said.status).toBe(200)
        const raised = yield* readOpenProject(journal)
        expect(raised.tasks.get(parent)?.phase).toMatchObject({
          _tag: 'Raised', cause: { _tag: 'Work', reason: 'NoRule', evidence: [own] },
        })
      } finally { server.stop() }
    } finally { kill() }
  })))), 180_000)

test('unnamed, forged and wrong-part command citations are still refused', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* partsDone(journal)
    writeFileSync(join(dir, 'marker'), '7')
    const seen = yield* observeParent(journal, dir, path, state)
    state = seen.state
    const own = recorded(state, parent).evidence
    const firstPhase = state.tasks.get(first)?.phase
    if (firstPhase?._tag !== 'Done' || !firstPhase.outcomes[0]) throw new Error('Expected the first part’s Done capture')
    const older = firstPhase.outcomes[0].evidence
    const source = { task: second, doneIn: state.tasks.get(second)!.changedIn }
    const wrongDone = { task: second, doneIn: state.tasks.get(first)!.changedIn }
    const kill = seen.kill
    try {
      const reviewKey = '5'.repeat(32)
      writeRun(dir, journal, path, reviewKey, reviewRun(reviewKey, seen.queuedIn, parent))
      boot(dir, reviewKey)
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      const before = state.read
      try {
        const refusals = [
          // A break must name the part it returns to; the parent's own capture has no name.
          factsFor(state, parent, own, 'Breaks'),
          // The bytes must be this review's own capture, never an invented output.
          factsFor(state, parent, { ...own, source, observed: { ...own.observed, stdout: 'forged' } }),
          // A named part must hold the exact Done this citation names.
          factsFor(state, parent, { ...own, source: { _tag: 'Part', ...wrongDone } }, 'Breaks'),
          // A part's older capture cannot stand for the parent's own observation.
          factsFor(state, parent, { ...older, source }, 'Breaks'),
        ]
        for (const facts of refusals) {
          const said = yield* Effect.promise(() => post(server, token(reviewKey), {
            read: before, ...line(parent), move: 'review', input: { facts },
          }))
          expect(said.status).toBe(400)
        }
        expect(yield* journal.eventsAfter(before)).toEqual([])
        const still = yield* readOpenProject(journal)
        expect(still.tasks.get(parent)?.phase).toMatchObject({ _tag: 'Reviewing' })
        // The same capture holds once it is cited as a claim with no name.
        const said = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: before, ...line(parent), move: 'review', input: { facts: factsFor(state, parent, own) },
        }))
        expect(said.status).toBe(200)
      } finally { server.stop() }
    } finally { kill() }
  })))), 180_000)

test('a named part break of the parent’s own capture still routes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* partsDone(journal)
    // The parent re-observes the same marker its parts observed: the fresh capture repeats the
    // part's own review bytes, so naming that part is the exact part the observation covers.
    const seen = yield* observeParent(journal, dir, path, state)
    state = seen.state
    const own = recorded(state, parent).evidence
    const kill = seen.kill
    try {
      const reviewKey = '6'.repeat(32)
      writeRun(dir, journal, path, reviewKey, reviewRun(reviewKey, seen.queuedIn, parent))
      boot(dir, reviewKey)
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      try {
        const facts = factsFor(state, parent, {
          ...own, source: { _tag: 'Part', task: first, doneIn: state.tasks.get(first)!.changedIn },
        }, 'Breaks')
        const said = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: state.read, ...line(parent), move: 'review', input: { facts },
        }))
        expect(said.status).toBe(200)
        const after = yield* readOpenProject(journal)
        expect(after.tasks.get(parent)?.phase).toMatchObject({ _tag: 'Split' })
        expect(after.tasks.get(first)?.phase).toMatchObject({ _tag: 'Sent' })
      } finally { server.stop() }
    } finally { kill() }
  })))), 180_000)

// Review 9 finding 1 / brief 5 C7: the parent's own capture is genuine, but the name is a
// separate claim. A sibling that never observed those bytes cannot be returned by relabelling
// the same output with its exact Done reference.
test('a parent capture relabelled with a sibling’s Done reference returns no part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* partsDone(journal)
    // The parts observed the marker while it held; the parent observes a value no part saw.
    writeFileSync(join(dir, 'marker'), '7')
    const seen = yield* observeParent(journal, dir, path, state)
    state = seen.state
    const own = recorded(state, parent).evidence
    expect(own.observed).toMatchObject({ _tag: 'CommandOutput', exit: 0, stdout: '7' })
    const kill = seen.kill
    try {
      const reviewKey = '4'.repeat(32)
      writeRun(dir, journal, path, reviewKey, reviewRun(reviewKey, seen.queuedIn, parent))
      boot(dir, reviewKey)
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      const before = state.read
      try {
        const facts = factsFor(state, parent, {
          ...own, source: { _tag: 'Part', task: second, doneIn: state.tasks.get(second)!.changedIn },
        }, 'Breaks')
        const said = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: before, ...line(parent), move: 'review', input: { facts },
        }))
        expect(said.status).toBe(400)
        expect(yield* Effect.promise(() => said.json())).toMatchObject({ code: 'InvalidEvidence', why: expect.stringContaining('direct part') })
        expect(yield* journal.eventsAfter(before)).toEqual([])
        const still = yield* readOpenProject(journal)
        expect(still.tasks.get(first)?.phase._tag).toBe('Done')
        expect(still.tasks.get(second)?.phase._tag).toBe('Done')
        expect(still.tasks.get(parent)?.phase).toMatchObject({ _tag: 'Reviewing' })
        // The same bytes are this review's own capture: as a claim with no name they hold.
        const holds = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: before, ...line(parent), move: 'review', input: { facts: factsFor(state, parent, own) },
        }))
        expect(holds.status).toBe(200)
        expect((yield* readOpenProject(journal)).tasks.get(parent)?.phase?._tag).toBe('Done')
      } finally { server.stop() }
    } finally { kill() }
  })))), 180_000)

// Review 9 finding 1: the engine's own failing capture is still this review's observation. A
// named part that did not fail cannot be returned by attaching its Done reference; the parent
// raises as its own breach (C1) and the sibling stays Done.
test('a parent’s failing own capture raises instead of returning a named part', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const journal = yield* open(path)
    let state = yield* partsDone(journal)
    writeFileSync(join(dir, 'marker'), 'bad')
    const seen = yield* observeParent(journal, dir, path, state)
    state = seen.state
    const own = recorded(state, parent).evidence
    expect(own.observed).toMatchObject({ _tag: 'CommandOutput', exit: 1, stdout: 'bad' })
    const kill = seen.kill
    try {
      const reviewKey = '3'.repeat(32)
      writeRun(dir, journal, path, reviewKey, reviewRun(reviewKey, seen.queuedIn, parent))
      boot(dir, reviewKey)
      const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
      const before = state.read
      try {
        const facts = factsFor(state, parent, {
          ...own, source: { _tag: 'Part', task: first, doneIn: state.tasks.get(first)!.changedIn },
        }, 'Breaks')
        const said = yield* Effect.promise(() => post(server, token(reviewKey), {
          read: before, ...line(parent), move: 'review', input: { facts },
        }))
        expect(said.status).toBe(200)
        const after = yield* readOpenProject(journal)
        expect(after.tasks.get(parent)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'NoRule' } })
        expect(after.tasks.get(first)?.phase._tag).toBe('Done')
        expect(after.tasks.get(second)?.phase._tag).toBe('Done')
      } finally { server.stop() }
    } finally { kill() }
  })))), 180_000)
