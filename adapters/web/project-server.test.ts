import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../core/actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../core/actions/staff-session.ts'
import { recordTaskCommands } from '../../core/actions/task.ts'
import { runTaskCommands } from '../../core/effects/project-commands.ts'
import {
  Direction, Name, Projection, ProposalValue, ReadPosition, Staff, StoredEvents, TaskKey, taskPromptCriteria,
  taskReviewCriteria, type LiveSession, type Of, type Project, type StoredEvent,
} from '../../core/schema/project.ts'
import { digest, journalGuidance, type Journal } from '../../core/services/project.ts'
import { fold, foldWithHistory } from '../../core/state/project.ts'
import { create, host, open, openingStaff, owner, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal, startTestServer } from '../../src/store/project.probe.ts'
import { acceptStaffing, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection, reviewAs, send, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { runProjectCli } from '../cli/project.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { openPageProject, receiveProjectPayload } from './app/project-state.ts'
import { projectEvents, projectSnapshot, projectSubmission } from './project.ts'
import { startProjectServer } from './project-server.ts'

const work = resolve(import.meta.dir, '../../bin/work.js')

// The prompt rule judges the result, the command rule observes the artifact. A recheck reruns
// the command; the prose rule is the reviewer's.
const withCommand = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [standard.rules[0]!, {
      ...standard.rules[0]!, name: 'Command check', brief: 'The command passes.',
      verification: { _tag: 'Command', text },
    }],
  })),
})
// The run record the live adapter reads: the token a staff session holds.
const runRecord = (dir: string, _path: string, token: string, _directory: string) => {
  const runKey = session.key.slice('session:'.length)
  const area = join(dir, '.work', 'test', 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key: session.key }, verifier: digest(token), proof: digest('test'),
  }))
  return runKey
}

// Brief 4b: `work start` serves a directory before a project exists. The page reads an empty
// journal as no project, and the owner's opening is the first submission the route accepts.
test('the page serves an empty journal and accepts the opening', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  expect(existsSync(path)).toBe(false)
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    expect(existsSync(path)).toBe(true)
    const empty = await fetch(new URL('api/project/snapshot', server.url))
    expect(empty.status).toBe(200)
    expect(await empty.json()).toEqual({ project: null, events: [], guidance: [] })
    const opened = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({
        read: 0, line: 'Project', move: 'open', input: {
          owner, roles: { host, pipeline, work: [] }, staff: openingStaff(staff), subscription,
        },
      }),
    })
    expect(opened.status).toBe(200)
    const openedBody = await opened.json() as { readonly guidance: readonly { readonly key: string }[] }
    expect(openedBody).toMatchObject({ events: [{ line: 'Project', from: null, move: 'open' }] })
    expect(openedBody.guidance.map(({ key }) => key).sort()).toEqual([
      'Role/role:host@1', 'Role/role:pipeline@1', 'Staffing/staffing@1',
    ])
    const snapshot: { project: { phase: { _tag: string }, owner: { _tag: string } } | null } =
      await (await fetch(new URL('api/project/snapshot', server.url))).json()
    expect(snapshot.project).toMatchObject({ phase: { _tag: 'Onboarding' }, owner: { _tag: 'Human' } })
  } finally { server.stop() }
}))

// Finding 1/B12: the shipped HTTP route carries the staff's own project credential, so the
// fileless result it reports is accepted for its attempt instead of becoming 403 WrongActor.
test('the shipped page accepts a staff report with its own credential', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    return { read: working.state.read, directory: journal.directory.href }
  })))
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '3'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: {
        origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json',
      },
      body: JSON.stringify({
        read, line: 'Task', key: taskKey, move: 'next',
        input: { attempt: 1, answer: 'VM a has 3 cores.' },
      }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ events: [{ line: 'Task', key: taskKey, from: 'Working', move: 'next' }] })
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const phase = after.tasks.get(taskKey)?.phase
    expect(phase?._tag === 'ReadyToReview' || phase?._tag === 'Reviewing').toBe(true)
    expect(phase).toMatchObject({
      result: { _tag: 'Attempt', files: [], answer: 'VM a has 3 cores.' },
    })
  } finally {
    server.stop()
    mux('kill-server')
  }
}))

// Finding 1/B12 through the shipped CLI: an answer-only report is a result, and the review's
// command observation proves it without any reported file.
test('the shipped CLI reports a fileless result and the page carries its command evidence', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  writeFileSync(join(dir, 'output'), '3')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand('cat output'))
    return { read: working.state.read, directory: journal.directory.href }
  })))
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '4'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  try {
    writeFileSync(join(dir, 'report.yaml'), 'attempt: 1\nanswer: VM a has 3 cores.\n')
    const printed: string[] = []
    const status = await Effect.runPromise(Effect.promise(() => runProjectCli(
      ['report', token, taskKey, '--on=' + read, '--file=report.yaml'],
      {
        cwd: dir, isTTY: true, env: { ...process.env, ARISTOTELES_TOKEN: token },
        out: (text) => printed.push(text), err: (text) => printed.push(text),
      },
    )))
    expect({ status, printed: printed.join('\n') }).toMatchObject({ status: 0 })
    expect(printed.join('\n')).toContain('Committed event')
    expect(printed.join('\n')).toContain('[guide live-work]')
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const phase = after.tasks.get(taskKey)?.phase
    expect(phase).toMatchObject({
      _tag: 'Reviewing',
      result: { _tag: 'Attempt', files: [], answer: 'VM a has 3 cores.' },
      outcomes: [{ _tag: 'Holds', evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '3' } } }],
    })
  } finally { mux('kill-server') }
}))

// Finding 10/B15: the reporter is not the only driver. The served page's own poll resumes a
// durable capture whose reporter died before the review append, and shows its output.
test('the served page poll resumes the capture its reporter left behind', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  // The page authenticates the owner through the directory's Git configuration.
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  writeFileSync(join(dir, 'output'), '3')
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand('cat output'))
    const ready = yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.state.read, move: 'next',
      input: { attempt: 1, answer: 'Waiting after an interrupted append.' } })
    const db = new Database(join(path, 'journal.db'))
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, liveTaskCommands(dir))))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      expect(yield* journal.eventsAfter(ready.state.read)).toEqual([])
      db.exec('DROP TRIGGER interrupted')
    } finally { db.close() }
  })))
  // A fresh observation would read 5; the durable capture keeps the observed 3.
  writeFileSync(join(dir, 'output'), '5')
  const server = await startTestServer(path, {}, 0)
  try {
    let row: { phase: { _tag: string; outcomes?: readonly { evidence: { observed?: { stdout?: string } } }[] } } | undefined
    for (let index = 0; index < 40 && row?.phase._tag !== 'Reviewing'; index++) {
      const snapshot: { project: { tasks: readonly { key: string, phase: { _tag: string } }[] } } =
        await (await fetch(new URL('api/project/snapshot', server.url))).json()
      row = snapshot.project.tasks.find((entry) => entry.key === taskKey)
      if (row?.phase._tag !== 'Reviewing') await Bun.sleep(35)
    }
    expect(row?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '3' } } }],
    })
  } finally { server.stop() }
}))

// Brief 3 d finding 5/B20: contention crosses the transports. Work is submitted through the
// served HTTP route, its command holds at the provider boundary in the page's own run, and
// the installed `work wait` runs with the staff's live credential while the page keeps
// polling. One invocation produces one capture; the second scheduler refuses instead of
// queueing behind the held command.
type Phase = { _tag: string; outcomes?: readonly { evidence?: { observed?: { stdout?: string } } }[] }
const servedPhase = async (server: Awaited<ReturnType<typeof startProjectServer>>): Promise<Phase | undefined> => {
  const snapshot: { project: { tasks: readonly { key: string; phase: Phase }[] } } =
    await (await fetch(new URL('api/project/snapshot', server.url))).json()
  return snapshot.project.tasks.find((entry) => entry.key === taskKey)?.phase
}
const waitForPhase = async (server: Awaited<ReturnType<typeof startProjectServer>>, tag: string) => {
  for (let index = 0; index < 300; index++) {
    const phase = await servedPhase(server)
    if (phase?._tag === tag) return phase
    await Bun.sleep(20)
  }
  throw new Error('The task did not reach ' + tag)
}
const fixturesUnderGit = (dir: string) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}
const reportFile = (dir: string) =>
  writeFileSync(join(dir, 'report.yaml'),
    "attempt: 1\nanswer: Result\nfiles:\n  - path: output\n    image:\n      _tag: Present\n      contents: '7'\n    changed:\n      - first: 1\n        last: 1\n")

test('the served page and the installed work wait never run one command twice', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  fixturesUnderGit(dir)
  writeFileSync(join(dir, 'output'), '7')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand(
      "printf 'run\\n' >> runs; while [ ! -f release ]; do sleep 0.02; done; printf 3"))
    return { read: working.state.read, directory: journal.directory.href }
  })))
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '5'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ read, line: 'Task', key: taskKey, move: 'next', input: { attempt: 1, answer: 'Observed VM.' } }),
    })
    expect(response.status).toBe(200)
    const runs = join(dir, 'runs')
    for (let index = 0; index < 300 && !existsSync(runs); index++) await Bun.sleep(20)
    expect(existsSync(runs)).toBe(true)
    const starter = Bun.spawn([process.execPath, work, 'wait', token, '--noguide'], {
      cwd: dir, env: { ...process.env, WORK_DIR: dir }, stdout: 'pipe', stderr: 'pipe',
    })
    let stdout = ''
    let stderr = ''
    const pump = async (stream: ReadableStream<Uint8Array>, add: (text: string) => void) => {
      const reader = stream.getReader()
      const decoder = new TextDecoder()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        add(decoder.decode(value, { stream: true }))
      }
      add(decoder.decode())
    }
    const outDone = pump(starter.stdout, (text) => { stdout += text })
    const errDone = pump(starter.stderr, (text) => { stderr += text })
    try {
      // An idle wait prints its waiting lines at once and stays alive while the command is
      // held; it must not start a second observation behind the page's runner.
      for (let index = 0; index < 400 && !(stdout + stderr).includes('Nothing is due.'); index++) await Bun.sleep(20)
      expect(stdout + stderr).toContain('Nothing is due.')
      expect(starter.exitCode).toBeNull()
      expect(readFileSync(runs, 'utf8')).toBe('run\n')
      expect((await servedPhase(server))?._tag).toBe('ReadyToReview')
      starter.kill('SIGTERM')
      await starter.exited
      await Promise.all([outDone, errDone])
      expect(stdout + stderr).toContain('work wait')
    } finally {
      if (starter.exitCode === null) starter.kill('SIGKILL')
      await starter.exited
      await Promise.all([outDone, errDone])
    }
    writeFileSync(join(dir, 'release'), '')
    expect(await waitForPhase(server, 'Reviewing')).toMatchObject({
      outcomes: [{ _tag: 'Holds', evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '3' } } }],
    })
    expect(readFileSync(runs, 'utf8')).toBe('run\n')
    const events = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
      Effect.flatMap((journal) => journal.eventsAfter(ReadPosition.make(0))))))
    expect(events.filter((event) => event.line === 'Task' && event.from === 'ReadyToReview')).toHaveLength(1)
  } finally { server.stop(); mux('kill-server') }
}))

// Brief 3 d finding 5/B20: the child process that reported through the installed CLI dies
// while it holds the command. The dead runner's guard is free once its observation has ended;
// the page's next poll runs the issued receipt again and appends one capture.
test('a killed CLI runner releases its command guard and the page runs the capture once', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  fixturesUnderGit(dir)
  writeFileSync(join(dir, 'output'), '7')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand(
      "printf 'run\\n' >> runs; while [ -f hold ]; do sleep 0.02; done; printf 3"))
    return { read: working.state.read, directory: journal.directory.href }
  })))
  writeFileSync(join(dir, 'hold'), '')
  reportFile(dir)
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '6'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const runs = join(dir, 'runs')
  const runner = Bun.spawn([process.execPath, work, 'report', token, taskKey, '--on=' + read,
    '--file=report.yaml', '--noguide'], {
    cwd: dir, env: { ...process.env, WORK_DIR: dir }, stdout: 'pipe', stderr: 'pipe',
  })
  try {
    for (let index = 0; index < 400 && !existsSync(runs); index++) await Bun.sleep(20)
    expect(existsSync(runs)).toBe(true)
    runner.kill('SIGKILL')
    await runner.exited
    expect(readFileSync(runs, 'utf8')).toBe('run\n')
    rmSync(join(dir, 'hold'))
    const server = await startTestServer(path, {}, 0)
    try {
      expect(await waitForPhase(server, 'Reviewing')).toMatchObject({
        outcomes: [{ _tag: 'Holds', evidence: { observed: { _tag: 'CommandOutput', exit: 0, stdout: '3' } } }],
      })
      expect(readFileSync(runs, 'utf8')).toBe('run\nrun\n')
      const events = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
        Effect.flatMap((journal) => journal.eventsAfter(ReadPosition.make(0))))))
      expect(events.filter((event) => event.line === 'Task' && event.from === 'ReadyToReview')).toHaveLength(1)
    } finally { server.stop() }
  } finally {
    runner.kill('SIGKILL')
    await runner.exited
    mux('kill-server')
  }
}))

test('dropping a started ReadyToReview task over HTTP without a finding returns 400 InvalidEvidence', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const read = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const reported = yield* staffInput(journal, {
      line: 'Task', key: taskKey, read: working.state.read, move: 'next',
      input: { attempt: 1, answer: 'The artifact already stands.' },
    })
    return reported.state.read
  })))
  fixturesUnderGit(dir)
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ read, line: 'Task', key: taskKey, move: 'drop', input: { why: 'The result is enough.' } }),
    })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidEvidence' })
  } finally { server.stop() }
}))

const SnapshotWire = Schema.Struct({
  project: Projection,
  events: StoredEvents,
  guidance: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })),
})
const encodeSnapshotWire = Schema.encodeSync(SnapshotWire)
const snapshotPayload = (journal: Journal) =>
  Effect.flatMap(projectSnapshot(journal), (response) =>
    Effect.promise(async () => (await response.json()) as ReturnType<typeof encodeSnapshotWire>))
const eventsPayload = (journal: Journal, after: number) =>
  Effect.flatMap(projectEvents(journal, ReadPosition.make(after)), (response) =>
    Effect.promise(async () => {
      const body = await response.json() as { events?: readonly unknown[] } | readonly unknown[]
      if (Array.isArray(body)) return body
      return (body as { events?: readonly unknown[] }).events ?? []
    }))
const snapshotAt = (
  events: readonly StoredEvent[], read: number,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => {
  const kept = events.filter(({ number }) => number <= read)
  return encodeSnapshotWire({
    project: Result.getOrThrow(foldWithHistory(kept, null, guidance)).state,
    events: kept,
    guidance: [...guidance].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
  })
}
const dropUnstarted = (journal: Journal, state: Project) => ownerInput(journal, {
  ...taskLine, read: state.read, move: 'drop',
  input: { why: 'The intended work has changed.', found: { _tag: 'NotStarted', evidence: [artifactQuote] } },
})
const commitSessionEndBatch = (journal: Journal) => Effect.gen(function* () {
  const first = (yield* toWorking(journal)).state
  const other = TaskKey.make('task:continue')
  const sent = (yield* send(journal, first.read, other)).state
  const working = (yield* staffInput(journal, { line: 'Task', key: other, read: sent.read, move: 'next', input: {} })).state
  const pending = (yield* dropUnstarted(journal, working)).state
  const paused = (yield* observeSession(journal, pending, session.key, 'Paused')).state
  const resumed = (yield* observeSession(journal, paused, session.key, 'Live')).state
  const resumedSnapshot = yield* snapshotPayload(journal)
  const ended = yield* observeSession(journal, resumed, session.key, 'Ended')
  const endedSnapshot = yield* snapshotPayload(journal)
  const batchPayload = yield* eventsPayload(journal, resumed.read)
  return { resumed, resumedSnapshot, ended, endedSnapshot, batchPayload }
})

test('projectSnapshot returns a cache-control no-store header', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const snapshot = yield* projectSnapshot(journal)
    expect(snapshot.headers.get('cache-control')).toBe('no-store')
  }))),
))

test('projectEvents returns a cache-control no-store header', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const events = yield* projectEvents(journal, ReadPosition.make(0))
    expect(events.headers.get('cache-control')).toBe('no-store')
  }))),
))

test('projectSnapshot encodes the folded journal projection matching its stored events', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { resumed, resumedSnapshot, ended, endedSnapshot } = yield* commitSessionEndBatch(journal)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const guidance = journalGuidance(journal).snapshot()
    expect(resumedSnapshot).toEqual(snapshotAt(events, resumed.read, guidance))
    expect(endedSnapshot).toEqual(snapshotAt(events, ended.state.read, guidance))
  }))),
))

test('projectEvents serves a multi-line session-end batch that receiveProjectPayload folds to the committed state', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { resumed, resumedSnapshot, ended, batchPayload } = yield* commitSessionEndBatch(journal)
    expect(ended.following.map(({ move }) => move)).toEqual(['close', 'restart'])
    expect(batchPayload.map((event: unknown) => Number((event as { number: unknown }).number)))
      .toEqual([resumed.read + 1, resumed.read + 2, resumed.read + 3])
    const page = Result.getOrThrow(openPageProject(resumedSnapshot, () => {}))
    expect(Result.isSuccess(receiveProjectPayload(page, batchPayload))).toBe(true)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(page.current()).toEqual(ended.state)
    expect(page.events()).toEqual(events)
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(ended.state)
  }))),
))

test('projectSubmission refuses a head-only group review report', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const hostStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
    })
    const queueStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
    })
    const pipelineStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:pipeline', roles: [pipeline.key],
      subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
    })
    const staged = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({
        name: 'Stage ' + index, role: host.key, reviewer: maker.key,
      }))),
    })
    const journal = yield* open(path)
    const created = yield* create(journal, [maker], hostStaff)
    const staffed = yield* acceptStaffing(journal, created.state, {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    const started = yield* activateTasks(journal, staffed, staged)
    const live = started.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing bound host session')
    const sa = TaskKey.make('task:http-group-parent')
    const ra1 = TaskKey.make('task:http-group-ra1')
    const ra2 = TaskKey.make('task:http-group-ra2')
    const { key: ignored, ...draft } = draftFor(started, sa, host, maker)
    let state = (yield* ownerInput(journal, {
      read: started.read, line: 'Task', key: sa, move: 'open',
      input: {
        ...draft, _tag: 'Partition',
        partition: {
          why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
          parts: [ra1, ra2].map((task) => ({
            task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
            brief: 'Complete the part.', reviewer: draft.reviewer, labels: [],
            artifact: { _tag: 'None' as const }, stage: 'Stage 1',
            order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
          })),
        },
      },
    })).state
    const queue = (current: Project, key: Of<typeof TaskKey>, actor: LiveSession) => Effect.gen(function* () {
      let next = (yield* staffInput(journal, { read: current.read, line: 'Task', key, move: 'next', input: {} }, actor)).state
      next = (yield* staffInput(journal, { read: next.read, line: 'Task', key, move: 'next', input: {
        attempt: 1, answer: 'Result',
        files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      } }, actor)).state
      return (yield* recordTaskCommands(journal, key, next.read, [])).state
    })
    state = yield* queue(state, ra1, live)
    state = yield* queue(state, ra2, live)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    const phase = state.tasks.get(ra1)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected assignment')
    const evidence = {
      source: { _tag: 'None' as const },
      observed: { _tag: 'Quote' as const, file: ra1 + '.txt', lines: { first: 1, last: 1 }, text: '7' },
    }
    const headFindings = {
      outcomes: taskReviewCriteria(state, state.tasks.get(ra1)!).map((criterion) => ({
        _tag: 'Holds' as const, criterion, evidence,
      })),
      notes: [],
    }
    const actor = { _tag: 'Review' as const, session: live, line: 'Task' as const, key: ra1, queuedIn: phase.assignment.queuedIn }
    const partial = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST',
      body: JSON.stringify({
        read: state.read, line: 'Task', key: ra1, move: 'review',
        input: { members: [{ task: ra1, findings: headFindings }] },
      }),
    })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    expect(partial.status).toBe(400)
    expect(JSON.stringify(yield* Effect.promise(() => partial.json()))).toContain('one set of findings for every member')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

const routeStandard = TaskKey.make('task:route-nested-standard')
const routeParent = TaskKey.make('task:route-nested-parent')
const routeFirst = TaskKey.make('task:route-first')
const routeSecond = TaskKey.make('task:route-second')

const routeMarkerRule = {
  _tag: 'Rule' as const, name: 'Observed marker', brief: 'Observe the live artifact.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const routeMarkerDirection: Direction = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: [{ ...standard.rules[0]! }, routeMarkerRule],
  })),
})
const routePart = (task: Of<typeof TaskKey>) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.', stage: 'Write', order: { _tag: 'Independent' as const },
  reviewer: 'role:pipeline', labels: [], artifact: { _tag: 'None' as const }, why: 'This part fits one attempt.',
})
const routeSplit = (...parts: ReturnType<typeof routePart>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const routePromptFindings = (project: Project, key: Of<typeof TaskKey>, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, criterion, evidence,
  })),
  notes: [],
})
const finishRoutePart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, marker: string) => Effect.gen(function* () {
  const started = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  const phase = started.tasks.get(key)?.phase
  if (phase?._tag !== 'Working') throw new Error('Expected the part to be working')
  const directory = fileURLToPath(journal.directory)
  writeFileSync(join(directory, `${key}.txt`), '7')
  writeFileSync(join(directory, 'marker'), marker)
  yield* staffInput(journal, {
    line: 'Task', key, read: started.read, move: 'next',
    input: {
      attempt: Number(phase.attempt.number), answer: 'Observed the artifact',
      files: [{ path: `${key}.txt`, image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    },
  })
  const observed = (yield* runTaskCommands(journal, key, liveTaskCommands(directory))).state
  const observedPhase = observed.tasks.get(key)?.phase
  if (observedPhase?._tag !== 'Reviewing' || !observedPhase.outcomes[0]) throw new Error('Expected captured command outcome')
  const seen = observedPhase.outcomes[0].evidence
  const reviewer = (yield* startChild(journal, observed, key, session, 'Review')).state
  const line = { line: 'Task', key } as const
  const done = (yield* submit(journal, { ...line, read: reviewer.read, move: 'review', input: { findings: routePromptFindings(reviewer, key, seen) } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer, line)) }))).state
  return { state: done, seen }
})

const prepareReadyRouteParent = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, routeMarkerDirection)
  const { key, ...draft } = draftFor(active)
  let state = (yield* ownerInput(journal, {
    line: 'Task', key, read: active.read, move: 'open',
    input: { ...draft, _tag: 'Partition', partition: routeSplit(routePart(routeStandard)) },
  })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key: routeStandard, read: state.read, move: 'split', input: routeSplit(routePart(routeParent)),
  })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key: routeParent, read: state.read, move: 'split',
    input: routeSplit(routePart(routeFirst), routePart(routeSecond)),
  })).state
  const firstDone = yield* finishRoutePart(journal, state, routeFirst, '3')
  const secondDone = yield* finishRoutePart(journal, firstDone.state, routeSecond, '5')
  return { state: secondDone.state, firstSeen: firstDone.seen, secondSeen: secondDone.seen }
})

const postServedParentReview = async (
  path: string,
  pick: (cases: {
    readonly unnamed: unknown
    readonly older: unknown
    readonly forged: unknown
    readonly exact: unknown
  }) => unknown,
) => {
  const dir = dirname(dirname(path))
  const prepared = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { firstSeen, secondSeen } = yield* prepareReadyRouteParent(journal)
    writeFileSync(join(dir, 'marker'), '3')
    const observed = (yield* runTaskCommands(journal, routeParent, liveTaskCommands(dir))).state
    const root = (yield* startChild(journal, observed, routeParent, session, 'Review')).state
    const phase = root.tasks.get(routeParent)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned' || !phase.outcomes[0])
      throw new Error('Expected the assigned parent review')
    const seen = phase.outcomes[0].evidence
    const source = { _tag: 'Part' as const, task: routeFirst, doneIn: root.tasks.get(routeFirst)!.changedIn }
    return {
      read: root.read, queuedIn: phase.assignment.queuedIn, firstSeen, seen,
      cases: {
        unnamed: routePromptFindings(root, routeParent, seen, 'Breaks'),
        older: routePromptFindings(root, routeParent, { ...secondSeen, source }, 'Breaks'),
        forged: routePromptFindings(root, routeParent, { ...seen, source, observed: { ...seen.observed, stdout: '9' } }, 'Breaks'),
        exact: routePromptFindings(root, routeParent, { ...seen, source }, 'Breaks'),
      },
    }
  })))
  const runKey = session.key.slice('session:'.length)
  const token = 'run.' + runKey + '.' + '3'.repeat(64)
  const area = join(dir, '.work', 'test', 'project-runs')
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Review', session: { _tag: 'Session', key: session.key }, verifier: digest(token),
    queuedIn: prepared.queuedIn, line: { _tag: 'Task', key: routeParent },
  }))
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: { origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({
        read: prepared.read, line: 'Task', key: routeParent, move: 'review', input: { findings: pick(prepared.cases) },
      }),
    })
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    return { status: response.status, beforeRead: prepared.read, after }
  } finally {
    server.stop()
    mux('kill-server')
  }
}

test('work wait observes a ReadyToReview parent’s command rule into Reviewing', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  const { firstSeen } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const prepared = yield* prepareReadyRouteParent(journal)
    expect(prepared.state.tasks.get(routeParent)?.phase).toMatchObject({ _tag: 'ReadyToReview' })
    return prepared
  })))
  writeFileSync(join(dir, 'marker'), '3')
  const status = await runProjectCli(['wait', '--noguide'], {
    cwd: dir, isTTY: true, env: { ...process.env }, out: () => {}, err: () => {},
  })
  expect(status).toBe(0)
  const waiting = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
  const phase = waiting.tasks.get(routeParent)?.phase
  expect(phase).toMatchObject({ _tag: 'Reviewing' })
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected parent review command capture')
  expect(phase.outcomes[0].evidence).toEqual(firstSeen)
}), 30_000)

test('the review submission route refuses an unnamed parent command capture with 400', () => withJournal(async (path) => {
  const { status, beforeRead, after } = await postServedParentReview(path, (cases) => cases.unnamed)
  expect(status).toBe(400)
  expect(after.read).toBe(beforeRead)
}), 30_000)

test('the review submission route refuses a sibling’s older command capture on a parent break with 400', () => withJournal(async (path) => {
  const { status, beforeRead, after } = await postServedParentReview(path, (cases) => cases.older)
  expect(status).toBe(400)
  expect(after.read).toBe(beforeRead)
}), 30_000)

test('the review submission route refuses forged command output bytes on a parent break with 400', () => withJournal(async (path) => {
  const { status, beforeRead, after } = await postServedParentReview(path, (cases) => cases.forged)
  expect(status).toBe(400)
  expect(after.read).toBe(beforeRead)
}), 30_000)

test('the review submission route accepts the parent review’s own capture naming the matching part with 200', () => withJournal(async (path) => {
  const { status, after } = await postServedParentReview(path, (cases) => cases.exact)
  expect(status).toBe(200)
  expect(after.tasks.get(routeFirst)?.phase._tag).not.toBe('Done')
}), 30_000)
