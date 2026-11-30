import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { runTaskCommands } from '../../core/effects/project-commands.ts'
import { Direction } from '../../core/schema/project.ts'
import { digest } from '../../core/services/project.ts'
import { open, session, staffInput, withJournal } from '../../src/store/project.probe.ts'
import { promptDirection, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { runProjectCli } from '../cli/project.ts'
import { bootstrapSocket } from '../live/bootstrap.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { startProjectServer } from './project-server.ts'

// The prompt rule judges the result, the command rule observes the target. A recheck reruns
// the command; the prose rule is the reviewer's.
const withCommand = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [standard.rules[0]!, {
      ...standard.rules[0]!, name: 'Command check', text: 'The command passes.',
      verification: { _tag: 'Command', text },
    }],
  })),
})
// The run record the live adapter reads: the token a staff session holds.
const runRecord = (dir: string, path: string, token: string, directory: string) => {
  const runKey = session.key.slice('session:'.length)
  const area = join(dir, '.work', 'project-runs', digest(directory + '\0' + path))
  mkdirSync(area, { recursive: true })
  writeFileSync(join(area, runKey + '.json'), JSON.stringify({
    _tag: 'Staff', session: { _tag: 'Session', key: session.key }, verifier: digest(token), proof: digest('test'),
  }))
  return runKey
}

// Finding 1/B12: the shipped HTTP route carries the staff's own project credential, so the
// fileless result it reports is accepted for its attempt instead of becoming 403 WrongActor.
test('the shipped page accepts a staff report with its own credential', () => withJournal(async (path) => {
  const dir = dirname(path)
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    return { read: working.state.read, directory: journal.directory.href }
  })))
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '3'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const response = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST',
      headers: {
        origin: server.url.origin, authorization: 'Bearer ' + token, 'content-type': 'application/json',
      },
      body: JSON.stringify({
        read, line: 'Task', key: taskKey, move: 'next',
        input: { attempt: 1, summary: 'VM a has 3 cores.' },
      }),
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject([{ line: 'Task', key: taskKey, from: 'Working', move: 'next' }])
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const phase = after.tasks.get(taskKey)?.phase
    expect(phase?._tag === 'ReadyToReview' || phase?._tag === 'Reviewing').toBe(true)
    expect(phase).toMatchObject({
      result: { _tag: 'Attempt', files: [], summary: 'VM a has 3 cores.' },
    })
  } finally {
    server.stop()
    mux('kill-server')
  }
}))

// Finding 1/B12 through the shipped CLI: a summary-only report is a result, and the review's
// command observation proves it without any reported file.
test('the shipped CLI reports a fileless result and the page carries its command evidence', () => withJournal(async (path) => {
  const dir = dirname(path)
  writeFileSync(join(dir, 'artifact'), '3')
  const { read, directory } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand('cat artifact'))
    return { read: working.state.read, directory: journal.directory.href }
  })))
  const token = 'run.' + session.key.slice('session:'.length) + '.' + '4'.repeat(64)
  const runKey = runRecord(dir, path, token, directory)
  const mux = (...args: string[]) => Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
  expect(mux('new-session', '-d', '-s', 'boot-' + runKey, 'sleep 60').exitCode).toBe(0)
  try {
    writeFileSync(join(dir, 'report.yaml'), 'attempt: 1\nsummary: VM a has 3 cores.\n')
    const printed: string[] = []
    const status = await Effect.runPromise(Effect.promise(() => runProjectCli(
      ['report', token, taskKey, '--on=' + read, '--file=report.yaml'],
      {
        cwd: dir, isTTY: true, env: { ...process.env, ARISTOTELES_DB: path, ARISTOTELES_TOKEN: token },
        out: (text) => printed.push(text), err: (text) => printed.push(text), gitUser: () => 'Owner',
      },
    )))
    expect({ status, printed: printed.join('\n') }).toMatchObject({ status: 0 })
    expect(printed.join('\n')).toContain('Committed event')
    expect(printed.join('\n')).toContain('[guide practices/live-work]')
    const after = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(Effect.flatMap(readOpenProject))))
    const phase = after.tasks.get(taskKey)?.phase
    expect(phase).toMatchObject({
      _tag: 'Reviewing',
      result: { _tag: 'Attempt', files: [], summary: 'VM a has 3 cores.' },
      outcomes: [{ _tag: 'Holds', evidence: { _tag: 'CommandOutput', exit: 0, stdout: '3' } }],
    })
  } finally { mux('kill-server') }
}))

// Finding 10/B15: the reporter is not the only driver. The served page's own poll resumes a
// durable capture whose reporter died before the review append, and shows its output.
test('the served page poll resumes the capture its reporter left behind', () => withJournal(async (path) => {
  const dir = dirname(path)
  // The page authenticates the owner through the directory's Git configuration.
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  writeFileSync(join(dir, 'artifact'), '3')
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, withCommand('cat artifact'))
    const ready = yield* staffInput(journal, { line: 'Task', key: taskKey, read: working.state.read, move: 'next',
      input: { attempt: 1, summary: 'Waiting after an interrupted append.' } })
    const db = new Database(path)
    try {
      db.exec("CREATE TRIGGER interrupted BEFORE INSERT ON project_event BEGIN SELECT RAISE(ABORT, 'lost write'); END")
      expect(yield* Effect.result(runTaskCommands(journal, taskKey, liveTaskCommands(dir))))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
      expect(yield* journal.eventsAfter(ready.state.read)).toEqual([])
      db.exec('DROP TRIGGER interrupted')
    } finally { db.close() }
  })))
  // A fresh observation would read 5; the durable capture keeps the observed 3.
  writeFileSync(join(dir, 'artifact'), '5')
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    let row: { phase: { _tag: string; outcomes?: readonly { evidence: { stdout?: string } }[] } } | undefined
    for (let index = 0; index < 40 && row?.phase._tag !== 'Reviewing'; index++) {
      const snapshot: { project: { tasks: readonly { key: string, phase: { _tag: string } }[] } } =
        await (await fetch(new URL('api/project/snapshot', server.url))).json()
      row = snapshot.project.tasks.find((entry) => entry.key === taskKey)
      if (row?.phase._tag !== 'Reviewing') await Bun.sleep(35)
    }
    expect(row?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ evidence: { _tag: 'CommandOutput', exit: 0, stdout: '3' } }],
    })
  } finally { server.stop() }
}))
