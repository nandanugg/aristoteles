import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { LaunchText, ReadPosition, type Staff } from '../../core/schema/project.ts'
import { open, staff as fixtureStaff, withJournal } from '../../src/store/project.probe.ts'
import { sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { bootstrapSocket } from './bootstrap.ts'
import { projectRuns } from './project-runs.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  delete process.env.T3CODE_HOME
  delete process.env.T3_STUB_SHOW
})
const mux = (dir: string, ...args: string[]) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const candidate = (launch?: string): Omit<Staff, 'checks'> => {
  const { checks: _checks, ...rest } = fixtureStaff
  return launch === undefined ? rest : { ...rest, launch: LaunchText.make(launch) }
}
const noPrivateSession = (dir: string) => {
  const listed = mux(dir, 'list-sessions', '-F', '#{session_name}')
  expect(listed.exitCode !== 0 || listed.stdout.toString().trim() === '').toBe(true)
}
const writeResponder = (dir: string) => {
  const script = join(dir, 'trial-responder.mjs')
  writeFileSync(script, [
    "import { createInterface } from 'node:readline'",
    "console.log('ready')",
    "const lines = createInterface({ input: process.stdin })",
    "lines.on('line', (line) => {",
    '  const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(line)?.[0]',
    "  if (marker) console.log('reply ' + marker + ' ok')",
    '})',
    'setInterval(() => {}, 1000)',
    '',
  ].join('\n'))
  return script
}

test('the opening probe requires a runner address and proves Started and Watched', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    expect(yield* Effect.result(projectRuns(dir, journal, {}).staffProbe.opening()))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    expect(yield* projectRuns(dir, journal, { TMUX_PANE: '%1' }).staffProbe.opening())
      .toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
    const home = mkdtempSync(join(tmpdir(), 'staff-trial-env-'))
    roots.push(home)
    mkdirSync(join(home, 'userdata'))
    writeFileSync(join(home, 'userdata', 'environment-id'), 'environment-1\n')
    expect(yield* projectRuns(dir, journal, {
      TMUX_PANE: '%1', T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread',
    }).staffProbe.opening()).toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
  })))))

test('a pane trial runs the launch template, probes four checks, and leaves no session or events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const script = writeResponder(dir)
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' })
    const launch = `${process.execPath} ${script} --session {session} --model {model} --prompt {prompt}`
    const checks = yield* runs.staffProbe.trial(candidate(launch), project)
    expect(checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Answered', 'Watched', 'Stopped'])
    expect(checks.map(({ _tag }) => _tag)).not.toContain('Metered')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    noPrivateSession(dir)
  })))))

test('a pane trial whose launch cannot start returns no checks and leaves no process', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' })
    const checks = yield* runs.staffProbe.trial(candidate('definitely-missing-binary'), project)
    expect(checks).toEqual([])
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    noPrivateSession(dir)
  })))))

const t3Stub = (home: string) => {
  const versions = join(home, 'runtime', 'versions', '0.1.14')
  mkdirSync(versions, { recursive: true })
  const file = join(versions, 't3')
  const script = join(home, 't3-trial-stub.mjs')
  const log = join(home, 'log')
  writeFileSync(script, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n')
const [command, sub, target, message] = args
if (command === 'thread' && sub === 'start') {
  process.stdout.write(JSON.stringify({ threadId: 'trial-thread', projectId: 'project', runId: 'run:1' }) + '\\n')
} else if (command === 'thread' && sub === 'show') {
  try { process.stdout.write(readFileSync(process.env.T3_STUB_SHOW, 'utf8')) } catch { process.exit(1) }
} else if (command === 'thread' && sub === 'send') {
  const current = JSON.parse(readFileSync(process.env.T3_STUB_SHOW, 'utf8'))
  const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(message ?? '')?.[0] ?? ''
  current.messages = [
    ...current.messages,
    { role: 'user', text: message },
    { role: 'assistant', text: 'reply ' + marker + ' ok' },
  ]
  current.thread = {
    ...current.thread, status: 'completed', activeRunId: null,
    pendingRequestCount: 0, settledAt: '2026-12-07T00:00:00.000Z',
  }
  writeFileSync(process.env.T3_STUB_SHOW, JSON.stringify(current))
  process.stdout.write(JSON.stringify({ threadId: target, runId: 'run:1', delivery: 'started' }) + '\\n')
} else {
  process.exit(1)
}
`)
  writeFileSync(file, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`)
  chmodSync(file, 0o755)
  return log
}
const trialShow = (threadId: string) => JSON.stringify({
  thread: {
    threadId, status: 'running', activeRunId: 'run:1', pendingRequestCount: 0,
    settledAt: null, link: 'https://app.t3.codes/threads/e/1',
  },
  messages: [],
  error: null,
})

test('a T3 thread trial probes four checks and cleans up its launch file', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const home = mkdtempSync(join(tmpdir(), 'staff-trial-t3-'))
    roots.push(home)
    mkdirSync(join(home, 'userdata'))
    writeFileSync(join(home, 'userdata', 'environment-id'), 'environment-1\n')
    const log = t3Stub(home)
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    writeFileSync(process.env.T3_STUB_SHOW, trialShow('trial-thread'))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread' })
    const checks = yield* runs.staffProbe.trial(candidate('agent --trial'), project)
    expect(checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Answered', 'Watched', 'Stopped'])
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain('thread start')
    expect(calls).toContain('thread send')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    const area = join(dir, '.work', 'test', 'project-runs')
    const files = existsSync(area) ? readdirSync(area) : []
    expect(files.filter((name) => name.endsWith('.launch.json'))).toEqual([])
  })))))
