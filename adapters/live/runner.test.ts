import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Schema } from 'effect'
import { ProjectCredential } from '../../core/services/project.ts'
import { readProject } from '../../core/actions/staff-session.ts'
import { Address, LaunchText, Markdown, Name, Rationale, ReadPosition, StaffSessionKey, staffedIn, runnerId, type Staff } from '../../core/schema/project.ts'
import { open, staff as probeStaff, ownerInput, staffInput, startSession } from '../../src/store/project.probe.ts'
import { agree, hostKey, readyActivation } from '../../src/store/project-activation.probe.ts'
import { draftFor } from '../../src/store/task.probe.ts'
import { sendTask } from '../../core/actions/task.ts'
import { Authority } from '../../core/actions/project.ts'
import { observeSession } from '../../core/actions/staff-session.ts'
import { TaskKey } from '../../core/schema/project.ts'
import { initialStaffing, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { runProjectCli } from '../cli/project.ts'
import { runnerFor, THREAD_REPLY_DEADLINE_MS, THREAD_REPLY_POLL_MS, waitForThreadReply } from './runner.ts'
import { projectRuns } from './project-runs.ts'
import { resolveT3, t3Doctor, t3Ended, t3Settled, t3ThreadShow, t3ThreadStart, t3UsageLimited } from './t3-contract.ts'
import { threadNotStoppedWords, withStaffBrief } from '../words/project.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  delete process.env.T3CODE_HOME
  delete process.env.T3_STUB_SHOW
  delete process.env.T3_STUB_LOG
  delete process.env.T3_STUB_THREAD
  delete process.env.T3_STUB_FAIL
})

const root = () => {
  const made = mkdtempSync(join(tmpdir(), 't3-runner-'))
  roots.push(made)
  return made
}
const address = (thread: string, environment: string) => ({
  _tag: 'Thread' as const,
  thread: Address.Thread.make(thread),
  environment: Address.Environment.make(environment),
})

const stub = (home: string): string => {
  const versions = join(home, 'runtime', 'versions', '0.1.14')
  mkdirSync(versions, { recursive: true })
  const file = join(versions, 't3')
  writeFileSync(file, [
    '#!/bin/sh',
    'printf "%s\\n" "$*" >> "$T3_STUB_LOG"',
    'case "$1" in',
    '  --version) printf "t3 v0.1.14\\n" ;;',
    'esac',
    'if [ "$1 $2 $3" = "thread start --help" ]; then printf "%s\\n" "--json"; exit 0; fi',
    'case "$1 $2" in',
    '  "thread --help") printf "list start send show\\n" ;;',
    '  "thread start") if [ -n "$T3_STUB_FAIL" ]; then printf "no thread for you\\n" >&2; exit 1; fi; printf \'{"threadId":"%s","projectId":"project","runId":"run:1"}\\n\' "$T3_STUB_THREAD" ;;',
    '  "thread show") cat "$T3_STUB_SHOW" ;;',
    '  "thread list") printf "[]\\n" ;;',
    'esac',
    '',
  ].join('\n'))
  chmodSync(file, 0o755)
  return file
}
const show = (threadId: string, values: {
  readonly status?: string
  readonly activeRunId?: string | null
  readonly pendingRequestCount?: number
  readonly settled?: boolean
  readonly title?: string | null
  readonly error?: string | null
  readonly messages?: readonly { readonly role: 'user' | 'assistant' | 'system'; readonly text: string }[]
} = {}) => JSON.stringify({
  thread: {
    threadId,
    status: values.status ?? 'running',
    activeRunId: values.activeRunId === undefined ? 'run:1' : values.activeRunId,
    pendingRequestCount: values.pendingRequestCount ?? 0,
    settledAt: values.settled === true ? '2026-12-07T00:00:00.000Z' : null,
    title: values.title ?? null,
    link: 'https://app.t3.codes/threads/example/' + threadId,
  },
  messages: values.messages ?? [],
  error: values.error ?? null,
})
const environmentId = (home: string, value = 'environment-1') => {
  mkdirSync(join(home, 'userdata'), { recursive: true })
  writeFileSync(join(home, 'userdata', 'environment-id'), value)
}
const threadShown = (messages: readonly { readonly role: 'user' | 'assistant' | 'system'; readonly text: string }[]) => ({
  thread: {
    threadId: Address.Thread.make('thread-1'),
    status: 'running' as const,
    activeRunId: Name.make('run:1'),
    pendingRequestCount: ReadPosition.make(0),
    settledAt: null,
    title: null,
    link: null,
  },
  error: null,
  messages: messages.map((message) => ({ role: message.role, text: Markdown.make(message.text) })),
})
const fakeClock = () => {
  let current = 0
  const sleeps: number[] = []
  const clock = {
    now: () => current,
    sleep: (milliseconds: number) => {
      sleeps.push(milliseconds)
      current += milliseconds
    },
  }
  return { clock, sleeps, now: () => current }
}

test('a T3 reply that arrives after 3 s passes within the 120 s deadline', () => {
  const { clock, sleeps, now } = fakeClock()
  const asked = 'aristoteles-check-12345678-abcdef01'
  const expected = 'reply ' + asked + ' ok'
  const result = waitForThreadReply('t3', '/project', Address.Thread.make('thread-1'), asked, expected, clock,
    () => threadShown([
      { role: 'user', text: asked },
      ...(now() >= 3_000 ? [{ role: 'assistant' as const, text: expected }] : []),
    ]))
  expect(result).toBe('Done')
  expect(now()).toBe(4_000)
  expect(sleeps).toEqual([THREAD_REPLY_POLL_MS, THREAD_REPLY_POLL_MS])
})

test('a T3 reply absent at the 120 s deadline returns Unavailable and an earlier reply never counts', () => {
  const { clock, sleeps, now } = fakeClock()
  const asked = 'aristoteles-check-12345678-abcdef01'
  const expected = 'reply ' + asked + ' ok'
  const result = waitForThreadReply('t3', '/project', Address.Thread.make('thread-1'), asked, expected, clock,
    () => threadShown([
      { role: 'user', text: asked },
      { role: 'assistant', text: expected },
      { role: 'user', text: asked },
    ]))
  expect(result).toBe('Unavailable')
  expect(now()).toBe(THREAD_REPLY_DEADLINE_MS)
  expect(sleeps).toHaveLength(THREAD_REPLY_DEADLINE_MS / THREAD_REPLY_POLL_MS)
  expect(sleeps.every((milliseconds) => milliseconds === THREAD_REPLY_POLL_MS)).toBe(true)
})

test('the pinned T3 contract resolves a version and reads the pinned JSON shape', () => {
  const home = root()
  const binary = stub(home)
  writeFileSync(join(home, 'runtime', 'service-state.json'), JSON.stringify({ protocol: 3, activeVersion: '0.1.14' }))
  expect(resolveT3({ T3CODE_HOME: home, HOME: home, PATH: '' })).toBe(binary)

  const project = join(home, 'project')
  mkdirSync(project)
  process.env.T3CODE_HOME = home
  process.env.T3_STUB_LOG = join(home, 'log')
  process.env.T3_STUB_THREAD = 'thread-1'
  process.env.T3_STUB_SHOW = join(home, 'show.json')
  writeFileSync(process.env.T3_STUB_SHOW, show('thread-1', {
    status: 'completed', activeRunId: null, settled: true, title: 'Thread title',
    messages: [{ role: 'user', text: 'a prompt' }, { role: 'assistant', text: 'an answer' }],
  }))

  expect(t3ThreadStart(binary, project, 'a prompt')).toEqual({
    threadId: Address.Thread.make('thread-1'), projectId: Name.make('project'), runId: Name.make('run:1'),
  })
  const shown = t3ThreadShow(binary, project, 'thread-1')
  expect(shown?.thread).toMatchObject({ status: 'completed', settledAt: expect.any(Date), title: 'Thread title' })
  expect(String(shown?.thread.threadId)).toBe('thread-1')
  expect(shown?.messages.map(({ role, text }) => ({ role, text: String(text) }))).toEqual([
    { role: 'user', text: 'a prompt' }, { role: 'assistant', text: 'an answer' },
  ])
  expect(t3Settled(shown!.thread)).toBe(true)
  expect(t3Ended(shown!.thread)).toBe(false)
  expect(t3Ended({ ...shown!.thread, status: 'failed' })).toBe(true)
  expect(t3UsageLimited(Rationale.make('Claude AI usage limit reached'), 'failed', null)).toBe(true)
  expect(t3UsageLimited(Rationale.make('Claude AI usage limit reached'), 'running', Name.make('run:1'))).toBe(false)
  expect(t3UsageLimited(Rationale.make('Claude AI usage limit reached'), 'failed', Name.make('run:1'))).toBe(false)
  expect(t3UsageLimited(Rationale.make('a compile error'), 'failed', null)).toBe(false)
  expect(readFileSync(process.env.T3_STUB_LOG, 'utf8')).toContain('thread start')
  expect(t3Doctor(binary, project)).toStartWith('ok ')
})

test('a T3 runner spawns with a private launch file, observes Running, Paused and Ended', () => {
  const home = root()
  const binary = stub(home)
  const dir = join(home, 'project')
  const area = join(home, 'runs')
  mkdirSync(dir)
  mkdirSync(area)
  process.env.T3CODE_HOME = home
  process.env.T3_STUB_LOG = join(home, 'log')
  process.env.T3_STUB_THREAD = 'thread-1'
  process.env.T3_STUB_SHOW = join(home, 'show.json')
  const runner = address('host-thread', 'environment-1')
  const operations = runnerFor(runner, { dir: pathToFileURL(dir), area: pathToFileURL(area) })
  expect(String(runnerId(runner))).toBe('environment-1/host-thread')

  const launched = operations.spawn({
    key: Name.make('a'.repeat(32)), staff: { key: 'staff:worker' } as Staff, prompt: LaunchText.make('first prompt'),
    token: Schema.decodeUnknownSync(ProjectCredential)('run.' + 'a'.repeat(32) + '.' + 'b'.repeat(64)),
    session: StaffSessionKey.make('session:' + 'a'.repeat(32)), nonce: undefined, project: new URL('file://' + dir),
  })
  expect(launched).toMatchObject({ _tag: 'Thread', thread: 'thread-1', environment: 'environment-1' })
  const material = join(area, 'a'.repeat(32) + '.launch.json')
  expect(statSync(material).mode & 0o777).toBe(0o600)
  expect(JSON.parse(readFileSync(material, 'utf8'))).toMatchObject({
    ARISTOTELES_TOKEN: 'run.' + 'a'.repeat(32) + '.' + 'b'.repeat(64), threadId: 'thread-1',
  })
  expect(readFileSync(process.env.T3_STUB_LOG, 'utf8')).toContain(material)

  writeFileSync(process.env.T3_STUB_SHOW, show('thread-1'))
  expect(operations.observe(Name.make('a'.repeat(32)), launched)).toBe('Running')
  writeFileSync(process.env.T3_STUB_SHOW, show('thread-1', { status: 'completed', activeRunId: null, settled: true }))
  expect(operations.observe(Name.make('a'.repeat(32)), launched)).toBe('Running')
  writeFileSync(process.env.T3_STUB_SHOW, show('thread-1', { status: 'failed', settled: true, activeRunId: null, error: 'usage limit reached' }))
  expect(operations.observe(Name.make('a'.repeat(32)), launched)).toBe('Paused')
  operations.stop(Name.make('a'.repeat(32)), launched)
  expect(operations.observe(Name.make('a'.repeat(32)), launched)).toBe('Paused')
  writeFileSync(process.env.T3_STUB_SHOW, show('thread-1', { status: 'completed', activeRunId: null, settled: true }))
  expect(operations.observe(Name.make('a'.repeat(32)), launched, undefined, undefined, undefined, 'Ended')).toBe('Ended')
  operations.cleanup(Name.make('a'.repeat(32)))
  expect(() => readFileSync(material)).toThrow()
  expect(binary).toContain('0.1.14')
})

test('session start in a T3 thread binds the host as that Thread', async () => {
  const home = root()
  const project = join(home, 'project')
  const db = join(project, '.work', 'test')
  mkdirSync(project)
  environmentId(home)
  const env = { T3CODE_HOME: home, T3CODE_THREAD_ID: 'host-thread' }
  const out: string[] = []
  const err: string[] = []
  const status = await runProjectCli(['session', 'start', '--project=test', '--noguide'], {
    cwd: project, env, isTTY: false, out: (line) => out.push(line), err: (line) => err.push(line)
  })
  expect(err).toEqual([])
  expect(status).toBe(0)
  expect(out[0]).toStartWith('Host session ')
  const view = await Effect.runPromise(Effect.scoped(open(db, 'Read', pathToFileURL(project)).pipe(Effect.flatMap(readProject))))
  const host = [...view.sessions.values()].find((session) => session._tag === 'Live')
  expect(host?.address).toMatchObject({ _tag: 'Thread', thread: 'host-thread', environment: 'environment-1' })
})

test('a staff thread spawns, a stop request waits, and an idle thread is not ended by the page', async () => {
  const home = root()
  stub(home)
  environmentId(home)
  const project = join(home, 'project')
  const db = join(project, '.work', 'test')
  mkdirSync(project)
  process.env.T3CODE_HOME = home
  process.env.T3_STUB_LOG = join(home, 'log')
  process.env.T3_STUB_THREAD = 'staff-thread'
  process.env.T3_STUB_SHOW = join(home, 'show.json')
  writeFileSync(process.env.T3_STUB_SHOW, show('staff-thread'))

  const hostAddress = address('host-thread', 'environment-1')
  const hostKey = StaffSessionKey.make('session:' + 'd'.repeat(32))
  const key = StaffSessionKey.make('session:' + 'e'.repeat(32))
  const other = [...initialStaffing().staff.keys()][1]!
  const steps = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(db, 'Create', pathToFileURL(project))
    const staffed = yield* sharedStaffing(journal)
    yield* startSession(journal, staffed, {
      key: hostKey, staff: [...initialStaffing().staff.keys()][0]!, address: hostAddress, staffedIn: staffedIn(staffed),
    })
    const host = yield* readProject(journal)
    const runs = projectRuns(project, journal, { T3CODE_HOME: home }, undefined, withStaffBrief)
    const live = yield* runs.sessions.launch(other, key, staffedIn(host))
    const waiting = yield* Effect.result(runs.sessions.end(key))
    const before = yield* readProject(journal)
    yield* Effect.sync(() => writeFileSync(process.env.T3_STUB_SHOW!, show('staff-thread', {
      status: 'completed', activeRunId: null, pendingRequestCount: 0, settled: true,
    })))
    const ended = yield* runs.sessions.observe(key)
    return { live, waiting, before, ended }
  })))
  const launched = steps.live?.state.sessions.get(key)
  expect(launched?._tag).toBe('Live')
  if (launched?._tag === 'Live') expect(launched.address).toMatchObject({
    _tag: 'Thread', thread: 'staff-thread', environment: 'environment-1',
  })

  // No answer: the end fails, keeps the session Live, and writes the stop request.
  expect(steps.waiting).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
  expect(steps.before.sessions.get(key)?._tag).toBe('Live')
  expect(readFileSync(join(home, 'log'), 'utf8')).toContain('thread start')

  // The stub settles with no released journal work: the page leaves this idle thread alone.
  expect(steps.ended).toBeNull()

  expect(String(threadNotStoppedWords({ ...initialStaffing().staff.get(other)! }))).toContain("hasn't stopped — stop it in T3 Code")
})


test('the real cooperative stop ends a thread and closes its Requested work', async () => {
  const home = root()
  stub(home)
  environmentId(home)
  const project = join(home, 'project')
  const db = join(project, '.work', 'test')
  mkdirSync(project)
  process.env.T3CODE_HOME = home
  process.env.T3_STUB_LOG = join(home, 'log')
  process.env.T3_STUB_THREAD = 'worker-thread'
  process.env.T3_STUB_SHOW = join(home, 'show.json')
  writeFileSync(process.env.T3_STUB_SHOW, show('worker-thread', { status: 'completed', activeRunId: null, settled: true }))

  const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const fixture = yield* readyActivation(db)
    yield* agree(fixture.journal, fixture.project, fixture.files)
    const hostKey1 = hostKey(1)
    yield* fixture.operations.mark
    yield* fixture.operations.reserve(hostKey1)
    yield* fixture.operations.spawn
    const acked = yield* fixture.operations.acknowledge(hostKey1, fixture.nonces.get(hostKey1)!)
    const started = acked
    const hostLive = started.state.sessions.get(hostKey1)
    if (hostLive?._tag !== 'Live') throw new Error('Expected the host pane')
    const task = TaskKey.make('task:thread-stop')
    const { key: _draftKey, ...draft } = draftFor(started.state, task)
    const sent = yield* sendTask(fixture.journal, task, started.state.read, draft)
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: hostLive } as const) }))
    const withoutHost = yield* observeSession(fixture.journal, sent.state, hostKey1, 'Ended')
    const threadKey = StaffSessionKey.make('session:' + 'f'.repeat(32))
    const thread = yield* startSession(fixture.journal, withoutHost.state, {
      key: threadKey, staff: probeStaff.key,
      address: { _tag: 'Thread', thread: Address.Thread.make('worker-thread'), environment: Address.Environment.make('environment-1') },
      staffedIn: staffedIn(withoutHost.state),
    })
    const live = thread.state.sessions.get(threadKey)
    if (live?._tag !== 'Live') throw new Error('Expected the thread host')
    const working = yield* staffInput(fixture.journal, { read: thread.state.read, line: 'Task', key: task, move: 'next', input: {} }, live)
    const requested = yield* ownerInput(fixture.journal, { read: working.state.read, line: 'Task', key: task, move: 'drop',
      input: { why: Rationale.make('The owner ends the session.'), found: { _tag: 'None' } } })
    const stopped = yield* staffInput(fixture.journal, { read: requested.state.read, line: 'Task', key: task, move: 'stopped',
      input: { _tag: 'Work', attempt: 1, found: { _tag: 'NotStarted',
        evidence: [{ source: { _tag: 'None' }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: 'no change' } }] } } }, live)
    const runs = projectRuns(project, fixture.journal, { T3CODE_HOME: home }, undefined, withStaffBrief)
    const ended = yield* runs.sessions.observe(threadKey)
    return { ended, stopped, task }
  })))
  expect(outcome.ended?.state.sessions.get(StaffSessionKey.make('session:' + 'f'.repeat(32)))?._tag).toBe('Ended')
  expect(outcome.stopped.state.tasks.get(outcome.task)?.phase._tag).toBe('Dropped')
  const out: string[] = []
  const err: string[] = []
  const status = await runProjectCli(['status', '--noguide'], {
    cwd: project, env: { T3CODE_HOME: home, T3CODE_THREAD_ID: 'worker-thread' },
    isTTY: false, out: (line) => out.push(line), err: (line) => err.push(line),
  })
  expect(status).toBe(1)
  expect(err.join('\n')).toContain('RetiredSession')
})

test('a thread start that never starts cancels its Starting session and keeps the original error', async () => {
  const home = root()
  environmentId(home)
  const project = join(home, 'project')
  const db = join(project, '.work', 'test')
  mkdirSync(project)
  process.env.T3CODE_HOME = home
  const previousPath = process.env.PATH
  process.env.PATH = ''
  try {
    const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(db, 'Create', pathToFileURL(project))
      const staffed = yield* sharedStaffing(journal)
      const hostKey = StaffSessionKey.make('session:' + 'd'.repeat(32))
      yield* startSession(journal, staffed, {
        key: hostKey, staff: [...initialStaffing().staff.keys()][0]!,
        address: address('host-thread', 'environment-1'), staffedIn: staffedIn(staffed),
      })
      const other = [...initialStaffing().staff.keys()][1]!
      const key = StaffSessionKey.make('session:' + 'e'.repeat(32))
      const runs = projectRuns(project, journal, { T3CODE_HOME: home }, undefined, withStaffBrief)
      const failed = yield* Effect.result(runs.sessions.launch(other, key, staffedIn(staffed)))
      return { failed, view: yield* readProject(journal), key }
    })))
    expect(outcome.failed).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
    if (outcome.failed._tag === 'Failure') expect(outcome.failed.failure.why).toContain('t3 CLI was not found')
    expect(outcome.view.sessions.get(outcome.key)?._tag).toBe('Ended')
  } finally { process.env.PATH = previousPath }
})

test('a thread start that exits non-zero cancels its Starting session and keeps the original error', async () => {
  const home = root()
  stub(home)
  environmentId(home)
  const project = join(home, 'project')
  const db = join(project, '.work', 'test')
  mkdirSync(project)
  process.env.T3CODE_HOME = home
  process.env.T3_STUB_LOG = join(home, 'log')
  process.env.T3_STUB_THREAD = 'staff-thread'
  process.env.T3_STUB_SHOW = join(home, 'show.json')
  process.env.T3_STUB_FAIL = '1'
  const outcome = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(db, 'Create', pathToFileURL(project))
    const staffed = yield* sharedStaffing(journal)
    const hostKey = StaffSessionKey.make('session:' + 'd'.repeat(32))
    yield* startSession(journal, staffed, {
      key: hostKey, staff: [...initialStaffing().staff.keys()][0]!,
      address: address('host-thread', 'environment-1'), staffedIn: staffedIn(staffed),
    })
    const other = [...initialStaffing().staff.keys()][1]!
    const key = StaffSessionKey.make('session:' + 'e'.repeat(32))
    const runs = projectRuns(project, journal, { T3CODE_HOME: home }, undefined, withStaffBrief)
    const failed = yield* Effect.result(runs.sessions.launch(other, key, staffedIn(staffed)))
    return { failed, view: yield* readProject(journal), key }
  })))
  expect(outcome.failed).toMatchObject({ _tag: 'Failure', failure: { code: 'Unavailable' } })
  if (outcome.failed._tag === 'Failure') expect(outcome.failed.failure.why).toContain('thread start failed')
  expect(outcome.view.sessions.get(outcome.key)?._tag).toBe('Ended')
})
