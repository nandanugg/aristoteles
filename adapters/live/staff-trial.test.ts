import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { LaunchText, ReadPosition, Staff } from '../../core/schema/project.ts'
import { open, staff as fixtureStaff, withJournal } from '../../src/store/project.probe.ts'
import { sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { bootstrapSocket } from './bootstrap.ts'
import { projectRuns } from './project-runs.ts'
import { withStaffBrief } from '../words/project.ts'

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
const candidateWithBrief = (
  launch: string,
  brief: { readonly _tag: 'None' } | { readonly _tag: 'Present'; readonly text: string },
): Omit<Staff, 'checks'> => {
  const { checks: _checks, ...rest } = Schema.decodeUnknownSync(Staff)({
    ...fixtureStaff, launch: LaunchText.make(launch), brief,
  })
  return rest
}
const noPrivateSession = (dir: string) => {
  const listed = mux(dir, 'list-sessions', '-F', '#{session_name}')
  expect(listed.exitCode !== 0 || listed.stdout.toString().trim() === '').toBe(true)
}
// Run an effect with process environment values, restoring every one afterwards. The opening
// probe's watch reads process.env (its own tmux/T3 observation), not the projectRuns env map.
const withEnv = <A, E, R>(
  changes: Readonly<Record<string, string | undefined>>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> => Effect.acquireUseRelease(
  Effect.sync(() => {
    const saved = new Map<string, string | undefined>()
    for (const [key, value] of Object.entries(changes)) {
      saved.set(key, process.env[key])
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    return saved
  }),
  () => effect,
  (saved) => Effect.sync(() => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }),
)
// A fake tmux that a pane watch can read: a non-empty capture and a live non-shell process.
const fakeWatchTmux = () => {
  const root = mkdtempSync(join(tmpdir(), 'staff-trial-watch-'))
  roots.push(root)
  const bin = join(root, 'bin')
  mkdirSync(bin)
  const file = join(bin, 'tmux')
  writeFileSync(file, [
    '#!/bin/sh',
    'case "$1" in',
    '  capture-pane) printf "ready\\n" ;;',
    '  display-message) printf "0 bun\\n" ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'))
  chmodSync(file, 0o700)
  return bin
}
const writeResponder = (dir: string, confirmStop = true) => {
  const script = join(dir, 'trial-responder.mjs')
  writeFileSync(script, [
    "import { createInterface } from 'node:readline'",
    "console.log('ready')",
    "const lines = createInterface({ input: process.stdin })",
    "lines.on('line', (line) => {",
    '  const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(line)?.[0]',
    "  if (marker) console.log('reply ' + marker + ' ok')",
    ...(confirmStop ? ["  if (line.includes('stop now and reply stopped')) console.log('stopped')"] : []),
    '})',
    'setInterval(() => {}, 1000)',
    '',
  ].join('\n'))
  return script
}

test('the opening probe requires a runner address and proves Watched only when the address is readable', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    expect(yield* Effect.result(projectRuns(dir, journal, {}, undefined, withStaffBrief).staffProbe.opening()))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    // A pane address with no tmux reader behind it proves Started only.
    expect(yield* withEnv({ TMUX: undefined },
      projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief).staffProbe.opening()))
      .toEqual([{ _tag: 'Started' }])
    // A readable non-shell pane proves Watched.
    const bin = fakeWatchTmux()
    expect(yield* withEnv({ TMUX: 'fake', PATH: bin + ':' + (process.env.PATH ?? '') },
      projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief).staffProbe.opening()))
      .toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
  })))))

test('a pane trial runs the launch template, probes four checks, and leaves no session or events', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const script = writeResponder(dir)
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief)
    const launch = `${process.execPath} ${script} --session {session} --model {model} --prompt {prompt}`
    const checks = yield* runs.staffProbe.trial(candidate(launch), project)
    expect(checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Answered', 'Watched', 'Stopped'])
    expect(checks.map(({ _tag }) => _tag)).not.toContain('Metered')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    noPrivateSession(dir)
  })))))

const writePromptResponder = (dir: string, capture: string) => {
  const script = join(dir, 'trial-prompt-responder.mjs')
  writeFileSync(script, [
    "import { writeFileSync } from 'node:fs'",
    "import { createInterface } from 'node:readline'",
    "const promptAt = process.argv.indexOf('--prompt')",
    `writeFileSync(${JSON.stringify(capture)}, String(process.argv[promptAt + 1] ?? ''))`,
    "console.log('ready')",
    "const lines = createInterface({ input: process.stdin })",
    "lines.on('line', (line) => {",
    '  const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(line)?.[0]',
    "  if (marker) console.log('reply ' + marker + ' ok')",
    "  if (line.includes('stop now and reply stopped')) console.log('stopped')",
    '})',
    'setInterval(() => {}, 1000)',
    '',
  ].join('\n'))
  return script
}

test('a pane trial prompt carries a Present staff brief and leaves None unchanged', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const capture = join(dir, 'trial-prompt')
    const script = writePromptResponder(dir, capture)
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief)
    const launch = `${process.execPath} ${script} --session {session} --model {model} --prompt {prompt}`
    const trialPrompt = 'Aristoteles staff trial. Reply to a message with the marker it names. When asked to stop, reply stopped and stop.'
    const text = 'Keep trial replies under ten lines.'
    yield* runs.staffProbe.trial(candidateWithBrief(launch, { _tag: 'Present', text }), project)
    expect(readFileSync(capture, 'utf8')).toBe(`${trialPrompt}\n\nCustom instruction: ${text}`)
    yield* runs.staffProbe.trial(candidateWithBrief(launch, { _tag: 'None' }), project)
    const nonePrompt = readFileSync(capture, 'utf8')
    expect(nonePrompt).toBe(trialPrompt)
    expect(nonePrompt).not.toContain('Custom instruction')
  })))))

test('a pane trial whose Watched fails never probes Answered and records no Stopped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief)
    // A shell stays alive and would answer a marker, but a shell prompt is not watchable, so
    // the trial must never send the probe.
    const launch = `bash --noprofile --norc -c 'echo ready; while :; do read -r line || break; case "$line" in *aristoteles-check-*) printf "reply %s ok\\n" "$line";; esac; done' {prompt}`
    const checks = yield* runs.staffProbe.trial(candidate(launch), project)
    const tags = checks.map(({ _tag }) => _tag)
    expect(tags).toEqual(['Started'])
    expect(tags).not.toContain('Answered')
    expect(tags).not.toContain('Stopped')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    noPrivateSession(dir)
  })))))

test('a pane trial without a stopped reply records no Stopped and still cleans up its session', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const script = writeResponder(dir, false)
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief)
    const launch = `${process.execPath} ${script} --session {session} --model {model} --prompt {prompt}`
    const checks = yield* runs.staffProbe.trial(candidate(launch), project)
    expect(checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Answered', 'Watched'])
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    noPrivateSession(dir)
  })))))

test('a pane trial whose launch cannot start returns no checks and leaves no process', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { TMUX_PANE: '%1' }, undefined, withStaffBrief)
    const checks = yield* runs.staffProbe.trial(candidate('definitely-missing-binary'), project)
    expect(checks).toEqual([])
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    noPrivateSession(dir)
  })))))

type T3TrialMode = 'never-settles' | 'no-stopped' | 'settles'
const t3Stub = (home: string, mode: T3TrialMode = 'settles') => {
  const versions = join(home, 'runtime', 'versions', '0.1.14')
  mkdirSync(versions, { recursive: true })
  const file = join(versions, 't3')
  const script = join(home, 't3-trial-stub.mjs')
  const log = join(home, 'log')
  const sent = join(home, 'sent')
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(log)}, args.join(' ') + '\\n')
const mode = ${JSON.stringify(mode)}
const sentPath = ${JSON.stringify(sent)}
const [command, sub, target, message] = args
if (command === 'thread' && sub === 'start') {
  process.stdout.write(JSON.stringify({ threadId: 'trial-thread', projectId: 'project', runId: 'run:1' }) + '\\n')
} else if (command === 'thread' && sub === 'show') {
  // On the no-stopped path the first show after the stop send is unreadable, so the stop
  // probe returns Unavailable immediately; later shows still prove the thread settled.
  if (mode === 'no-stopped' && existsSync(sentPath)) {
    unlinkSync(sentPath)
    process.exit(1)
  }
  try { process.stdout.write(readFileSync(process.env.T3_STUB_SHOW, 'utf8')) } catch { process.exit(1) }
} else if (command === 'thread' && sub === 'send') {
  const current = JSON.parse(readFileSync(process.env.T3_STUB_SHOW, 'utf8'))
  const stop = String(message ?? '').includes('stop now and reply stopped')
  const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(message ?? '')?.[0] ?? ''
  const reply = stop ? 'stopped' : marker === '' ? 'ack' : 'reply ' + marker + ' ok'
  current.messages = [
    ...current.messages,
    { role: 'user', text: message },
    ...(mode === 'no-stopped' && stop ? [] : [{ role: 'assistant', text: reply }]),
  ]
  if (stop && mode !== 'never-settles') current.thread = {
    ...current.thread, status: 'completed', activeRunId: null,
    pendingRequestCount: 0, settledAt: '2026-12-07T00:00:00.000Z',
  }
  writeFileSync(process.env.T3_STUB_SHOW, JSON.stringify(current))
  if (stop && mode === 'no-stopped') writeFileSync(sentPath, '')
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
const t3Home = (prefix: string) => {
  const home = mkdtempSync(join(tmpdir(), prefix))
  roots.push(home)
  mkdirSync(join(home, 'userdata'))
  writeFileSync(join(home, 'userdata', 'environment-id'), 'environment-1\n')
  return home
}
const launchFiles = (dir: string) => {
  const area = join(dir, '.work', 'test', 'project-runs')
  return (existsSync(area) ? readdirSync(area) : []).filter((name) => name.endsWith('.launch.json'))
}

test('a T3 host opening is Watched only when its thread can be shown', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    const home = t3Home('staff-trial-open-')
    const log = t3Stub(home)
    const showPath = join(home, 'show.json')
    const env = { T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread' }
    // No readable thread: the address proves Started but not Watched.
    expect(yield* withEnv({ T3CODE_HOME: home, T3_STUB_SHOW: join(home, 'missing.json') },
      projectRuns(dir, journal, env, undefined, withStaffBrief).staffProbe.opening()))
      .toEqual([{ _tag: 'Started' }])
    writeFileSync(showPath, trialShow('host-thread'))
    expect(yield* withEnv({ T3CODE_HOME: home, T3_STUB_SHOW: showPath },
      projectRuns(dir, journal, env, undefined, withStaffBrief).staffProbe.opening()))
      .toEqual([{ _tag: 'Started' }, { _tag: 'Watched' }])
    expect(readFileSync(log, 'utf8')).toContain('thread show host-thread')
  })))))

test('a T3 thread trial probes four checks and cleans up its launch file', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const home = t3Home('staff-trial-t3-')
    const log = t3Stub(home)
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    writeFileSync(process.env.T3_STUB_SHOW, trialShow('trial-thread'))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread' }, undefined, withStaffBrief)
    const checks = yield* runs.staffProbe.trial(candidate('agent --trial'), project)
    expect(checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Answered', 'Watched', 'Stopped'])
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain('thread start')
    expect(calls).toContain('thread send')
    expect(calls).toContain('stop now and reply stopped')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    expect(launchFiles(dir)).toEqual([])
  })))))

test('a T3 trial whose thread never settles fails with the thread id and cleans its launch file', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const home = t3Home('staff-trial-t3-leak-')
    t3Stub(home, 'never-settles')
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    writeFileSync(process.env.T3_STUB_SHOW, trialShow('trial-thread'))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread' }, undefined, withStaffBrief)
    const failed = yield* Effect.result(runs.staffProbe.trial(candidate('agent --trial'), project))
    expect(failed).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    if (failed._tag === 'Failure') expect(String(failed.failure.why)).toContain('trial-thread')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    expect(launchFiles(dir)).toEqual([])
  })))))

test('a T3 trial that settles without a stopped reply records no Stopped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const dir = dirname(dirname(path))
    const home = t3Home('staff-trial-t3-no-stop-')
    const log = t3Stub(home, 'no-stopped')
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    writeFileSync(process.env.T3_STUB_SHOW, trialShow('trial-thread'))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const runs = projectRuns(dir, journal, { T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread' }, undefined, withStaffBrief)
    const checks = yield* runs.staffProbe.trial(candidate('agent --trial'), project)
    expect(checks.map(({ _tag }) => _tag)).toEqual(['Started', 'Answered', 'Watched'])
    expect(checks.map(({ _tag }) => _tag)).not.toContain('Stopped')
    expect(readFileSync(log, 'utf8')).toContain('stop now and reply stopped')
    expect((yield* journal.eventsAfter(ReadPosition.make(0))).length).toBe(before.length)
    expect(launchFiles(dir)).toEqual([])
  })))))
