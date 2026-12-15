import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { runTaskCommands } from '../../core/effects/project-commands.ts'
import { Direction, ReadPosition } from '../../core/schema/project.ts'
import { digest } from '../../core/services/project.ts'
import { host, open, openingStaff, owner, pipeline, session, staff, staffInput, subscription, withJournal, startTestServer } from '../../src/store/project.probe.ts'
import { promptDirection, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { runProjectCli } from '../cli/project.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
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
    // A guard that let the second runner through would leave this call waiting on the held
    // command, so the wait itself is bounded: contention must refuse, never queue behind it.
    const racing = Promise.all([starter.exited, new Response(starter.stdout).text(), new Response(starter.stderr).text()])
    const finished = await Promise.race([racing, Bun.sleep(10_000).then(() => null)])
    if (finished === null) starter.kill('SIGKILL')
    expect(finished).not.toBeNull()
    const [exit, stdout, stderr] = finished!
    expect({ exit, output: stdout + stderr }).toMatchObject({ exit: 0 })
    expect(stdout + stderr).toContain('work wait')
    expect(readFileSync(runs, 'utf8')).toBe('run\n')
    expect((await servedPhase(server))?._tag).toBe('ReadyToReview')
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
