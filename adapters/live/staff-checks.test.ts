import { afterEach, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { Address, StaffSessionKey, TokenCount, staffedIn, type StaffCheck } from '../../core/schema/project.ts'
import { readOpenProject, recordStaffCheck } from '../../core/actions/staff-session.ts'
import { create, open, session, staff, startSession, withJournal } from '../../src/store/project.probe.ts'
import { sharedStaffing } from '../../src/store/staff-session.probe.ts'
import { staffSessionOperations } from './staff-session.ts'
import { staffCheckFacts, staffCheckOpen } from '../../core/derived/project/staff-rows.ts'
import { staffCheckStatusWords } from '../words/project.ts'
import { dirname } from 'node:path'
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
const booted = (dir: string) => {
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

test('a check report records a per-staff fact once and the status derives Ready only at five', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: session.address, staffedIn: staffedIn(opened.state),
    })
    const facts: StaffCheck['_tag'][] = ['Started', 'Answered', 'Watched', 'Stopped', 'Counted']
    let state = live.state
    for (const [index, tag] of facts.entries()) {
      const checked = yield* recordStaffCheck(journal, state, session.key, { _tag: tag })
      expect(checked).not.toBeNull()
      state = checked!.state
      expect(staffCheckFacts(state, staff.key)).toHaveLength(index + 1)
      expect(String(staffCheckStatusWords(state, staff))).toBe(index === facts.length - 1 ? 'Ready' : `${index + 1} of 5 checks`)
    }
    expect(staffCheckOpen(state, staff.key)).toEqual([])
    expect(yield* recordStaffCheck(journal, state, session.key, { _tag: 'Started' })).toBeNull()
    const stored = yield* readOpenProject(journal)
    expect(stored.checks.get(staff.key)?.facts.map(({ _tag }) => _tag)).toEqual(facts)
  })))))

test('a live pane session records Watched and a real message round trip for Answered', async () => {
  await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = join(path, '..', '..')
    const pane = booted(dir)
    try {
      const journal = yield* open(path)
      const opened = yield* create(journal)
      yield* startSession(journal, opened.state, {
        key: session.key, staff: session.staff,
        address: { _tag: 'Pane', id: Address.Pane.make(pane) }, staffedIn: staffedIn(opened.state),
      })
      const runs = projectRuns(dir, journal, {})
      const checked = yield* runs.sessions.check(session.key)
      expect(checked?.state.checks.get(staff.key)?.facts.map(({ _tag }) => _tag)).toEqual(['Watched', 'Answered'])
      expect(mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString()).not.toContain('aristoteles-check-')
    } finally {
      mux(dir, 'kill-server')
    }
  }))))
})

// A fake tmux isolates send and capture failures the same way the bootstrap probes do:
// the pane's screen answers captures while the one command under test fails or never shows
// the marker.
const withFakePane = async <A>(
  mode: 'send-fails' | 'no-read-back',
  run: (log: string) => Promise<A>,
): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), 'staff-check-pane-'))
  roots.push(root)
  const bin = join(root, 'bin')
  const log = join(root, 'log')
  mkdirSync(bin)
  writeFileSync(join(bin, 'tmux'), [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> '${log}'`,
    'case "$1" in',
    '  list-panes) exit 1 ;;',
    `  capture-pane) printf 'bash-5.3$ \\n'; exit 0 ;;`,
    '  send-keys)',
    mode === 'send-fails'
      ? '    case " $* " in *" -l "*) printf "send failed\\n" >&2; exit 1 ;; esac'
      : '    :',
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

for (const mode of ['send-fails', 'no-read-back'] as const) test('a pane refuses Answered without a round trip (' + mode + ')', () =>
  withFakePane(mode, (log) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const dir = join(path, '..', '..')
    const journal = yield* open(path)
    const opened = yield* create(journal)
    yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff,
      address: { _tag: 'Pane', id: Address.Pane.make('%3') }, staffedIn: staffedIn(opened.state),
    })
    const runs = projectRuns(dir, journal, {})
    const checked = yield* runs.sessions.check(session.key)
    expect(checked?.state.checks.get(staff.key)?.facts.map(({ _tag }) => _tag)).toEqual(['Watched'])
    const calls = readFileSync(log, 'utf8')
    expect(calls).toContain('send-keys')
    expect(calls.includes('BSpace')).toBe(mode === 'no-read-back')
  }))))))

const t3Stub = (home: string, mode: 'reflect' | 'silent' | 'send-fails') => {
  const versions = join(home, 'runtime', 'versions', '0.1.14')
  mkdirSync(versions, { recursive: true })
  const file = join(versions, 't3')
  writeFileSync(file, [
    '#!/bin/sh',
    'case "$1 $2" in',
    mode === 'send-fails'
      ? '  "thread send") printf "send refused\\n" >&2; exit 1 ;;'
      : mode === 'reflect'
        ? '  "thread send") printf \'{"thread":{"threadId":"%s","status":"running","activeRunId":"run:1","pendingRequestCount":0,"settledAt":null,"link":"https://app.t3.codes/threads/e/1"},"messages":[{"role":"user","text":"%s"}],"error":null}\\n\' "$3" "$4" > "$T3_STUB_SHOW"; printf \'{"threadId":"%s","runId":"run:1","delivery":"started"}\\n\' "$3" ;;'
        : '  "thread send") printf \'{"threadId":"%s","runId":"run:1","delivery":"started"}\\n\' "$3" ;;',
    '  "thread show") cat "$T3_STUB_SHOW" ;;',
    'esac',
    '',
  ].join('\n'))
  chmodSync(file, 0o755)
}
const show = (thread: string, messages: readonly string[] = []) => JSON.stringify({
  thread: {
    threadId: thread, status: 'running', activeRunId: 'run:1', pendingRequestCount: 0,
    settledAt: null, link: 'https://app.t3.codes/threads/e/1',
  },
  messages: messages.map((text) => ({ role: 'user', text })),
  error: null,
})

for (const [mode, expected] of [
  ['reflect', ['Watched', 'Answered']],
  ['silent', ['Watched']],
  ['send-fails', ['Watched']],
] as const) test('a T3 thread records Watched and Answered only on a real message round trip (' + mode + ')', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const home = mkdtempSync(join(tmpdir(), 'staff-check-t3-'))
    roots.push(home)
    t3Stub(home, mode)
    process.env.T3CODE_HOME = home
    process.env.T3_STUB_SHOW = join(home, 'show.json')
    // A leftover message with the old deterministic marker cannot stand in for a send.
    writeFileSync(process.env.T3_STUB_SHOW, show('thread-1', ['aristoteles-check-11111111']))
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const address = {
      _tag: 'Thread' as const, thread: Address.Thread.make('thread-1'),
      environment: Address.Environment.make('environment-1'),
    }
    yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address, staffedIn: staffedIn(opened.state),
    })
    const runs = projectRuns(join(path, '..', '..'), journal, { T3CODE_HOME: home })
    const checked = yield* runs.sessions.check(session.key)
    expect(checked?.state.checks.get(staff.key)?.facts.map(({ _tag }) => _tag)).toEqual([...expected])
    if (mode === 'reflect')
      expect(readFileSync(process.env.T3_STUB_SHOW, 'utf8')).toMatch(/aristoteles-check-[0-9a-f]{8}-[0-9a-f]{8}/u)
  })))))

test('a pause count and a confirmed stop record Counted and Stopped for the staff', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* sharedStaffing(journal)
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
    yield* operations.launch(staff.key, key, staffedIn(project))
    fact = 'Paused'
    const paused = yield* operations.observe(key)
    expect(paused?.state.checks.get(staff.key)?.facts.map(({ _tag }) => _tag)).toContain('Counted')
    fact = 'Ended'
    const ended = yield* operations.end(key)
    expect(ended?.state.checks.get(staff.key)?.facts.map(({ _tag }) => _tag))
      .toEqual(['Started', 'Counted', 'Stopped'])
  })))))
