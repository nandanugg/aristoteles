import { afterEach, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { Address, Rationale, ReadPosition, StaffSessionKey, TokenCount, staffCheckOrder, staffedIn, type StaffCheck, type Of, type StaffKey } from '../../core/schema/project.ts'
import { readOpenProject, recordStaffCheck } from '../../core/actions/staff-session.ts'
import { create, open, ownerInput, session, staff, startSession, withJournal } from '../../src/store/project.probe.ts'
import { initialStaffing, sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { promptDirection, taskKey, toWorking } from '../../src/store/task.probe.ts'
import { digest, type Journal } from '../../core/services/project.ts'
import { runProjectCli } from '../cli/project.ts'
import { staffSessionOperations } from './staff-session.ts'
import { staffCheckFacts, staffCheckOpen } from '../../core/derived/project/staff-rows.ts'
import { staffCheckStatusWords, withStaffBrief } from '../words/project.ts'
import { bootstrapSocket } from './bootstrap.ts'
import { projectRuns } from './project-runs.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  delete process.env.T3CODE_HOME
  delete process.env.T3_STUB_SHOW
  delete process.env.T3_STUB_SEND
})
const mux = (dir: string, ...args: string[]) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
const otherStaff = () => {
  const key = [...initialStaffing().staff.keys()].find((candidate) => candidate !== staff.key)
  if (!key) throw new Error('Missing the non-host staff')
  return key
}
const factsOf = (journal: Journal, staffKey: Of<typeof StaffKey>) => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  return staffCheckFacts(project, events, staffKey).map(({ _tag }) => _tag)
})

// A pane running a non-shell responder answers the probe with a real reply line.
const bootedResponder = (dir: string) => {
  const run = session.key.slice('session:'.length)
  const script = join(dir, 'respond.mjs')
  writeFileSync(script, [
    "import { createInterface } from 'node:readline'",
    "console.log('ready')",
    "const lines = createInterface({ input: process.stdin })",
    "lines.on('line', (line) => {",
    '  const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(line)?.[0]',
    "  if (marker) console.log('reply ' + marker + ' ok')",
    '})',
    '',
  ].join('\n'))
  expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + run, '-c', dir,
    '--', process.execPath, script).exitCode).toBe(0)
  const pane = mux(dir, 'list-panes', '-t', '=boot-' + run, '-F', '#{pane_id}').stdout.toString().trim()
  for (let index = 0; index < 100; index++) {
    if (mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString().includes('ready')) return pane
    Bun.sleepSync(20)
  }
  throw new Error('The pane never printed ready')
}
const bootedShell = (dir: string) => {
  const run = session.key.slice('session:'.length)
  expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + run, '-c', dir,
    '--', 'bash', '--noprofile', '--norc', '-i').exitCode).toBe(0)
  const pane = mux(dir, 'list-panes', '-t', '=boot-' + run, '-F', '#{pane_id}').stdout.toString().trim()
  for (let index = 0; index < 100; index++) {
    if (mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString().includes('bash-')) return pane
    Bun.sleepSync(20)
  }
  throw new Error('The pane never printed its shell prompt')
}

test('stored checks union session check events and the status derives Ready only when every check is recorded', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    // The opening host stores Started and Watched in the same open append.
    const live = yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: session.address, staffedIn: staffedIn(opened.state),
    })
    let state = live.state
    let events = yield* journal.eventsAfter(ReadPosition.make(0))
    const total = staffCheckOrder.length
    expect(staffCheckFacts(state, events, staff.key).map(({ _tag }) => _tag)).toEqual(['Started', 'Watched'])
    const opening = staffCheckStatusWords(state, events, staff)
    expect(String(opening?.label)).toBe('2 of ' + total + ' checks')
    expect(String(opening?.title)).toBe('Open checks: Answered, Stopped, Metered')
    expect(opening?.state).toBe('partial')
    // Starts/Watched come from the stored host checks, so reporting them again is a no-op.
    expect(yield* recordStaffCheck(journal, state, session.key, { _tag: 'Started' })).toBeNull()
    expect(yield* recordStaffCheck(journal, state, session.key, { _tag: 'Watched' })).toBeNull()
    const missing: StaffCheck['_tag'][] = ['Answered', 'Stopped', 'Metered']
    const expected: StaffCheck['_tag'][] = ['Started', 'Answered', 'Watched', 'Stopped', 'Metered']
    for (const [index, tag] of missing.entries()) {
      const checked = yield* recordStaffCheck(journal, state, session.key, { _tag: tag })
      expect(checked).not.toBeNull()
      state = checked!.state
      events = yield* journal.eventsAfter(ReadPosition.make(0))
      const facts: StaffCheck['_tag'][] = ['Started', 'Watched', ...missing.slice(0, index + 1)]
      const shown = expected.filter((candidate) => facts.includes(candidate))
      expect(staffCheckFacts(state, events, staff.key).map(({ _tag }) => _tag)).toEqual(shown)
      const status = staffCheckStatusWords(state, events, staff)
      expect(String(status?.label)).toBe(shown.length === total ? 'Ready' : `${shown.length} of ${total} checks`)
      expect(status?.state).toBe(shown.length === total ? 'ready' : 'partial')
      expect(String(status?.title)).toBe(shown.length === total
        ? `All ${total} checks recorded`
        : `Open checks: ${expected.filter((candidate) => !facts.includes(candidate)).join(', ')}`)
    }
    expect(staffCheckOpen(state, events, staff.key)).toEqual([])
    const stored = yield* readOpenProject(journal)
    expect('checks' in stored).toBe(false)
    expect(staffCheckFacts(stored, events, staff.key).map(({ _tag }) => _tag)).toEqual(expected)
  })))))

test('a live pane session records Watched and a real message round trip for Answered', async () => {
  await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const pane = bootedResponder(dir)
    try {
      const journal = yield* open(path)
      const project = yield* sharedStaffing(journal)
      const other = otherStaff()
      yield* startSession(journal, project, {
        key: session.key, staff: other,
        address: { _tag: 'Pane', id: Address.Pane.make(pane) }, staffedIn: staffedIn(project),
      })
      const runs = projectRuns(dir, journal, {}, undefined, withStaffBrief)
      yield* runs.sessions.check(session.key)
      expect(yield* factsOf(journal, other)).toEqual(['Started', 'Answered', 'Watched'])
      expect(mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString())
        .toMatch(/reply aristoteles-check-[0-9a-f]{8}-[0-9a-f]{8} ok/u)
    } finally {
      mux(dir, 'kill-server')
    }
  }))))
})

// A fake tmux isolates send, capture and pane metadata failures the same way the bootstrap
// probes do. State files let capture advance from the echo line to a reply after Enter.
type FakePaneMode = 'send-fails' | 'no-reply-echo' | 'reply' | 'shell' | 'dead'
const withFakePane = async <A>(
  mode: FakePaneMode,
  run: (log: string) => Promise<A>,
): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), 'staff-check-pane-'))
  roots.push(root)
  const bin = join(root, 'bin')
  const state = join(root, 'state')
  const log = join(root, 'log')
  mkdirSync(bin)
  mkdirSync(state)
  const meta = mode === 'shell' ? '0 bash' : mode === 'dead' ? '1 bun' : '0 bun'
  const baseline = mode === 'shell' ? "printf 'bash-5.3$ \\n'" : "printf 'ready\\n'"
  const sendLine = mode === 'send-fails'
    ? "        printf 'send failed\\n' >&2; exit 1"
    : mode === 'reply' || mode === 'no-reply-echo'
      ? `        printf '%s' "$6" > '${state}/probe'\n        printf '$ %s\\n' "$6" > '${state}/echo'`
      : '        :'
  const enterLine = mode === 'reply'
    ? `        if [ -f '${state}/probe' ]; then\n          probe=$(cat '${state}/probe')\n          marker=\${probe#echo }\n          printf 'reply %s ok\\n' "$marker" > '${state}/reply'\n        fi`
    : '        :'
  writeFileSync(join(bin, 'tmux'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> '${log}'`,
    'case "$1" in',
    '  capture-pane)',
    `    if [ -f '${state}/reply' ]; then cat '${state}/reply'; exit 0; fi`,
    `    if [ -f '${state}/echo' ]; then cat '${state}/echo'; exit 0; fi`,
    `    ${baseline}; exit 0 ;;`,
    `  display-message) printf '${meta}\\n'; exit 0 ;;`,
    '  send-keys)',
    '    case " $* " in',
    `      *" -l "*)`,
    sendLine,
    '        exit 0 ;;',
    `      *" Enter"*)`,
    enterLine,
    '        exit 0 ;;',
    '    esac',
    '    exit 0 ;;',
    'esac',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o700 })
  const previousPath = process.env.PATH
  const previousTmux = process.env.TMUX
  process.env.PATH = bin + ':' + (previousPath ?? '')
  process.env.TMUX = 'fake'
  try {
    return await run(log)
  } finally {
    process.env.PATH = previousPath
    if (previousTmux === undefined) delete process.env.TMUX
    else process.env.TMUX = previousTmux
  }
}
const fakeCheck = (mode: FakePaneMode) => withFakePane(mode, (log) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const dir = dirname(dirname(path))
  const journal = yield* open(path)
  const project = yield* sharedStaffing(journal)
  const other = otherStaff()
  yield* startSession(journal, project, {
    key: session.key, staff: other,
    address: { _tag: 'Pane', id: Address.Pane.make('%3') }, staffedIn: staffedIn(project),
  })
  const runs = projectRuns(dir, journal, {}, undefined, withStaffBrief)
  yield* runs.sessions.check(session.key)
  return { facts: yield* factsOf(journal, other), calls: readFileSync(log, 'utf8') }
})))))

for (const mode of ['send-fails', 'no-reply-echo'] as const) test('a pane refuses Answered without a reply (' + mode + ')', async () => {
  const { facts, calls } = await fakeCheck(mode)
  expect(facts).toEqual(['Started', 'Watched'])
  expect(calls).toContain('send-keys')
  expect(calls.includes('Enter')).toBe(mode === 'no-reply-echo')
  expect(calls).not.toContain('BSpace')
})

test('a pane records Answered on a reply line after Enter', async () => {
  const { facts, calls } = await fakeCheck('reply')
  expect(facts).toEqual(['Started', 'Answered', 'Watched'])
  expect(calls).toContain('Enter')
  expect(calls).not.toContain('BSpace')
})

for (const mode of ['shell', 'dead'] as const) test('Watched rejects a dead shell prompt or dead pane and skips the answer probe (' + mode + ')', async () => {
  const { facts, calls } = await fakeCheck(mode)
  expect(facts).toEqual(['Started'])
  expect(calls).toContain('display-message')
  expect(calls).not.toContain('send-keys')
  expect(calls).not.toContain('aristoteles-check')
})

test('a live shell prompt records neither Watched nor Answered', async () => {
  await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = dirname(dirname(path))
    const pane = bootedShell(dir)
    try {
      const journal = yield* open(path)
      const project = yield* sharedStaffing(journal)
      const other = otherStaff()
      yield* startSession(journal, project, {
        key: session.key, staff: other,
        address: { _tag: 'Pane', id: Address.Pane.make(pane) }, staffedIn: staffedIn(project),
      })
      const runs = projectRuns(dir, journal, {}, undefined, withStaffBrief)
      yield* runs.sessions.check(session.key)
      expect(yield* factsOf(journal, other)).toEqual(['Started'])
    } finally {
      mux(dir, 'kill-server')
    }
  }))))
})

const t3Stub = (home: string, mode: 'reply' | 'echo' | 'before' | 'delayed' | 'send-fails') => {
  const versions = join(home, 'runtime', 'versions', '0.1.14')
  mkdirSync(versions, { recursive: true })
  const file = join(versions, 't3')
  const script = join(home, 't3-stub.mjs')
  const log = join(home, 'log')
  const delay = join(home, 'delay.json')
  const sent = join(home, 'sent')
  writeFileSync(script, `
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
const [command, sub, thread, message] = process.argv.slice(2)
const showPath = process.env.T3_STUB_SHOW
const delayPath = ${JSON.stringify(delay)}
const sentPath = ${JSON.stringify(sent)}
const mode = ${JSON.stringify(mode)}
appendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n')
const marker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(message ?? '')?.[0] ?? ''
if (command === 'thread' && sub === 'show') {
  // On the no-reply paths the first show after the send is unreadable, so the answer
  // probe returns Unavailable immediately instead of waiting the 120 s deadline.
  if ((mode === 'echo' || mode === 'before') && existsSync(sentPath)) {
    unlinkSync(sentPath)
    process.exit(1)
  }
  if (mode === 'delayed') {
    let pending = null
    try { pending = JSON.parse(readFileSync(delayPath, 'utf8')) } catch {}
    if (pending !== null && pending.remaining > 0) {
      const remaining = pending.remaining - 1
      if (remaining === 0) {
        const current = JSON.parse(readFileSync(showPath, 'utf8'))
        const asked = current.messages.findLast((item) => item.role === 'user' &&
          /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.test(item.text))
        const askedMarker = /aristoteles-check-[0-9a-f]+-[0-9a-f]+/u.exec(asked?.text ?? '')?.[0] ?? ''
        if (askedMarker !== '') current.messages = [...current.messages, { role: 'assistant', text: 'reply ' + askedMarker + ' ok' }]
        writeFileSync(showPath, JSON.stringify(current))
      }
      writeFileSync(delayPath, JSON.stringify({ remaining }))
    }
  }
  try { process.stdout.write(readFileSync(showPath, 'utf8')) } catch { process.exit(1) }
} else if (command === 'thread' && sub === 'send') {
  if (mode === 'send-fails') { process.stderr.write('send refused\\n'); process.exit(1) }
  const current = JSON.parse(readFileSync(showPath, 'utf8'))
  const user = { role: 'user', text: message }
  if (mode === 'reply') current.messages = [...current.messages, user, { role: 'assistant', text: 'reply ' + marker + ' ok' }]
  else if (mode === 'before') current.messages = [...current.messages, { role: 'assistant', text: 'reply ' + marker + ' ok' }, user]
  else {
    current.messages = [...current.messages, user]
    if (mode === 'delayed') writeFileSync(delayPath, JSON.stringify({ remaining: 3 }))
  }
  writeFileSync(showPath, JSON.stringify(current))
  if (mode === 'echo' || mode === 'before') writeFileSync(sentPath, '')
  process.stdout.write(JSON.stringify({ threadId: thread, runId: 'run:1', delivery: 'started' }) + '\\n')
} else {
  process.exit(1)
}
`)
  writeFileSync(file, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(script)} "$@"\n`)
  chmodSync(file, 0o755)
  return log
}
const show = (thread: string, messages: readonly { readonly role: 'user' | 'assistant' | 'system'; readonly text: string }[] = []) => JSON.stringify({
  thread: {
    threadId: thread, status: 'running', activeRunId: 'run:1', pendingRequestCount: 0,
    settledAt: null, link: 'https://app.t3.codes/threads/e/1',
  },
  messages,
  error: null,
})

for (const [mode, expected] of [
  ['reply', ['Started', 'Answered', 'Watched']],
  ['delayed', ['Started', 'Answered', 'Watched']],
  ['echo', ['Started', 'Watched']],
  ['before', ['Started', 'Watched']],
  ['send-fails', ['Started', 'Watched']],
] as const) test('a T3 thread records Answered only on an assistant reply after the sent message (' + mode + ')', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const home = mkdtempSync(join(tmpdir(), 'staff-check-t3-'))
    roots.push(home)
    const log = t3Stub(home, mode)
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    // A leftover message with the old deterministic marker cannot stand in for a send.
    writeFileSync(process.env.T3_STUB_SHOW, show('thread-1', [
      { role: 'user', text: 'aristoteles-check-11111111' },
      { role: 'assistant', text: 'reply aristoteles-check-11111111 ok' },
    ]))
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const other = otherStaff()
    const address = {
      _tag: 'Thread' as const, thread: Address.Thread.make('thread-1'),
      environment: Address.Environment.make('environment-1'),
    }
    yield* startSession(journal, project, {
      key: session.key, staff: other, address, staffedIn: staffedIn(project),
    })
    const runs = projectRuns(dirname(dirname(path)), journal, { T3CODE_HOME: home }, undefined, withStaffBrief)
    yield* runs.sessions.check(session.key)
    expect(yield* factsOf(journal, other)).toEqual([...expected])
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain('thread send')
    if (mode === 'reply') {
      expect(calls).toMatch(/reply with aristoteles-check-[0-9a-f]{8}-[0-9a-f]{8}/u)
      expect(readFileSync(process.env.T3_STUB_SHOW!, 'utf8'))
        .toMatch(/"role":"assistant"[^}]*aristoteles-check-[0-9a-f]{8}-[0-9a-f]{8}/u)
    }
    if (mode === 'delayed') {
      // The first shows after the send have no assistant reply; the poll keeps reading
      // until the reply lands rather than reading once.
      expect(calls.match(/^thread show /gmu)?.length ?? 0).toBeGreaterThanOrEqual(3)
    }
  })))))

test('the host session is watched but never answer-probed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const home = mkdtempSync(join(tmpdir(), 'staff-check-host-'))
    roots.push(home)
    const log = t3Stub(home, 'reply')
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    writeFileSync(process.env.T3_STUB_SHOW, show('host-thread'))
    const journal = yield* open(path)
    const opened = yield* create(journal)
    yield* startSession(journal, opened.state, {
      key: session.key, staff: staff.key,
      address: {
        _tag: 'Thread', thread: Address.Thread.make('host-thread'),
        environment: Address.Environment.make('environment-1'),
      },
      staffedIn: staffedIn(opened.state),
    })
    const runs = projectRuns(dirname(dirname(path)), journal, { T3CODE_HOME: home }, undefined, withStaffBrief)
    yield* runs.sessions.check(session.key)
    expect(yield* factsOf(journal, staff.key)).toEqual(['Started', 'Watched'])
    expect(existsSync(log) ? readFileSync(log, 'utf8') : '').not.toContain('thread send')
  })))))

test('the Answered probe runs once at launch and never from observe', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const other = otherStaff()
    const key = StaffSessionKey.make('session:answered-once')
    let watches = 0
    let answers = 0
    const operations = staffSessionOperations(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      launch: () => Effect.succeed({
        _tag: 'Thread' as const, thread: Address.Thread.make('thread-once'),
        environment: Address.Environment.make('environment-1'),
      }),
      stop: () => Effect.void,
      observe: () => Effect.succeed('Running'),
      child: () => Effect.void,
      watch: () => Effect.sync(() => { watches += 1; return 'Done' as const }),
      answer: () => Effect.sync(() => { answers += 1; return 'Unavailable' as const }),
    })
    const launched = yield* operations.launch(other, key, staffedIn(project))
    expect(launched.state.sessions.get(key)?._tag).toBe('Live')
    expect([watches, answers]).toEqual([1, 1])
    yield* operations.check(key)
    expect([watches, answers]).toEqual([1, 1])
    yield* operations.observe(key)
    expect([watches, answers]).toEqual([1, 1])
    expect(yield* factsOf(journal, other)).toEqual(['Started', 'Watched'])
  })))))

test('a check whose watch is Unavailable never answer-probes even when an answer would succeed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const other = otherStaff()
    const key = StaffSessionKey.make('session:watch-unavailable')
    let answers = 0
    const operations = staffSessionOperations(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      launch: () => Effect.succeed({
        _tag: 'Thread' as const, thread: Address.Thread.make('thread-unwatched'),
        environment: Address.Environment.make('environment-1'),
      }),
      stop: () => Effect.void,
      observe: () => Effect.succeed('Running'),
      child: () => Effect.void,
      watch: () => Effect.succeed('Unavailable' as const),
      answer: () => Effect.sync(() => { answers += 1; return 'Done' as const }),
    })
    yield* operations.launch(other, key, staffedIn(project))
    yield* operations.check(key)
    expect(answers).toBe(0)
    expect(yield* factsOf(journal, other)).toEqual(['Started'])
  })))))

test('a pause count records Metered, and ending a session never records Stopped', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
    const other = otherStaff()
    const key = StaffSessionKey.make('session:counted-stopped')
    let fact: 'Running' | 'Paused' | 'Ended' = 'Running'
    const operations = staffSessionOperations(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      launch: () => Effect.succeed({ _tag: 'Pane', id: Address.Pane.make('%9') }),
      stop: () => Effect.void,
      observe: () => Effect.sync(() => fact),
      child: () => Effect.void,
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
    }, undefined, () => ({ _tag: 'Reported', tokens: TokenCount.make(42) }))
    yield* operations.launch(other, key, staffedIn(project))
    fact = 'Paused'
    yield* operations.observe(key)
    expect(yield* factsOf(journal, other)).toContain('Metered')
    fact = 'Ended'
    yield* operations.end(key)
    const ended = yield* factsOf(journal, other)
    expect(ended).toEqual(['Started', 'Metered'])
    expect(ended).not.toContain('Stopped')
  })))))

test('only the staff stopped confirmation records Stopped after a stop request', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal, promptDirection)).state
    const requested = yield* ownerInput(journal, {
      read: working.read, line: 'Task', key: taskKey, move: 'drop',
      input: { why: Rationale.make('The work is no longer needed.') },
    })
    expect(requested.state.tasks.get(taskKey)?.phase._tag).toBe('Requested')
    const dir = dirname(dirname(path))
    const runKey = session.key.slice('session:'.length)
    const token = 'run.' + runKey + '.' + '5'.repeat(64)
    const area = join(dir, '.work', 'test', 'project-runs')
    mkdirSync(area, { recursive: true })
    writeFileSync(join(area, runKey + '.json'), JSON.stringify({
      _tag: 'Staff', session: { _tag: 'Session', key: session.key },
      verifier: digest(token), proof: digest('test'),
    }))
    expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + runKey, 'sleep', '60').exitCode).toBe(0)
    try {
      writeFileSync(join(dir, 'stopped.yaml'), Bun.YAML.stringify({
        _tag: 'NotStarted',
        evidence: [{
          source: { _tag: 'None' },
          observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' },
        }],
      }))
      const out: string[] = []
      const err: string[] = []
      const code = yield* Effect.promise(() => runProjectCli(
        ['stopped', taskKey, '--on=' + requested.state.read, '--file=stopped.yaml'], {
          cwd: dir, env: { ...process.env, ARISTOTELES_TOKEN: token }, isTTY: false,
          out: (line) => out.push(line), err: (line) => err.push(line),
        }))
      expect(err).toEqual([])
      expect(code).toBe(0)
      const project = yield* readOpenProject(journal)
      expect(project.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
      expect(yield* factsOf(journal, staff.key)).toContain('Stopped')
    } finally {
      mux(dir, 'kill-server')
    }
  })))))
