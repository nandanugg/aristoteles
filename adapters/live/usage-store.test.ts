import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, watch, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Address, LaunchText, StaffSessionKey, TokenCount, type Of, type Staff } from '../../core/schema/project.ts'
import { providerSessionLaunchUuid, providerSessionUuid } from '../../core/services/project.ts'
import { session as live, staff } from '../../src/store/project.probe.ts'
import { claudeProjectFolder, readSessionUsage } from './usage-store.ts'

const withRoot = async <A>(run: (root: string) => Promise<A>): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), 'usage-store-'))
  try {
    return await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const key = StaffSessionKey.make('session:' + 'a'.repeat(32))
// The launcher substitutes the UUID of the 32-hex suffix, not of the full journal key.
const launchUuid = String(providerSessionLaunchUuid(key))
const project = (root: string) => {
  const directory = join(root, 'project')
  mkdirSync(directory, { recursive: true })
  return directory
}
const withLaunch = (launch: string): Staff => ({ ...staff, launch: LaunchText.make(launch) })
const line = (value: unknown) => JSON.stringify(value) + '\n'
const claude = (launch = 'claude --model {model} --session-id {session} {prompt}') => withLaunch(launch)
const codex = withLaunch('codex --model {model} {prompt}')
const opencode = withLaunch('opencode --session {session} {prompt}')
const usageFor = (
  member: Staff, at: Of<typeof StaffSessionKey>, directory: string,
  options: Parameters<typeof readSessionUsage>[3] = {},
) => readSessionUsage({ ...live, key: at, staff: member.key }, member, directory, options)
const threadUsageFor = (
  member: Staff, at: Of<typeof StaffSessionKey>, threadId: string, directory: string,
  options: Parameters<typeof readSessionUsage>[3] = {},
) => readSessionUsage({
  ...live, key: at, staff: member.key,
  address: { _tag: 'Thread', thread: Address.Thread.make(threadId), environment: Address.Environment.make('environment-1') },
}, member, directory, options)
// A T3 Code state fixture in WAL mode. The writer stays open so the reader must see the WAL.
const t3State = (home: string, rows: ReadonlyArray<{
  readonly thread: string
  readonly native: string
  readonly provider: string
  readonly driver?: string
}>) => {
  const folder = join(home, '.t3', 'userdata')
  mkdirSync(folder, { recursive: true })
  const db = new Database(join(folder, 'statev2.sqlite'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`CREATE TABLE orchestration_v2_projection_provider_threads (
    provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL,
    provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER,
    updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT)`)
  const insert = db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads
    (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver)
    VALUES (?, ?, ?, 'active', '2026-12-07T00:00:00.000Z', ?, ?)`)
  for (const [index, row] of rows.entries())
    insert.run('provider-thread-' + index, row.thread, row.provider,
      JSON.stringify({ nativeThreadRef: { nativeId: row.native, strength: 'strong' } }), row.driver ?? null)
  return db
}
const hash = (file: string) => existsSync(file)
  ? createHash('sha256').update(readFileSync(file)).digest('hex')
  : 'absent'

test('Claude Code sums the four billed fields for the launched uuid', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  // Hashing the full journal key is a different UUID: this pins the launcher's id.
  expect(launchUuid).not.toBe(String(providerSessionUuid(key)))
  writeFileSync(join(folder, launchUuid + '.jsonl'), [
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: {
      input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3,
    } } }),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
    line({ type: 'user', message: { content: 'no usage here' } }),
  ].join(''))
  expect(usageFor(claude(), key, directory, { home, env: { HOME: home } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(22) })
}))

test('Claude Code uses a named file first and never adds the line fallback twice', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'notes.jsonl'),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: { input_tokens: 5 } } }))
  expect(usageFor(claude(), key, directory, { home }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(5) })
  writeFileSync(join(folder, launchUuid + '.jsonl'),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: { input_tokens: 10 } } }))
  expect(usageFor(claude(), key, directory, { home }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(10) })
}))

test('Claude Code ignores foreign lines in its own file and empty usage fields', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, launchUuid + '.jsonl'), [
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: { input_tokens: 5 } } }),
    line({ type: 'assistant', sessionId: 'another-session', message: { usage: { input_tokens: 999 } } }),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: {} } }),
  ].join(''))
  expect(usageFor(claude(), key, directory, { home }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(5) })
  writeFileSync(join(folder, launchUuid + '.jsonl'),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: {} } }))
  expect(usageFor(claude(), key, directory, { home })).toEqual({ _tag: 'NotReported' })
}))

test('Claude Code uses a provider total when present, otherwise cache fields count', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, launchUuid + '.jsonl'),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: {
      input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, total_tokens: 15,
    } } }))
  expect(usageFor(claude(), key, directory, { home }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(15) })
}))

test('Claude Code ignores another session, an absent folder and a malformed file', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'other.jsonl'),
    line({ type: 'assistant', sessionId: 'other', message: { usage: { input_tokens: 99 } } }))
  expect(usageFor(claude(), key, directory, { home })).toEqual({ _tag: 'NotReported' })
  expect(usageFor(claude(), key, directory, { home: join(root, 'none') })).toEqual({ _tag: 'NotReported' })
  writeFileSync(join(folder, launchUuid + '.jsonl'), '{not json\n{"sessionId":"' + launchUuid + '","message":{"usage":\n')
  expect(usageFor(claude(), key, directory, { home })).toEqual({ _tag: 'NotReported' })
}))

test('Claude Code counts one repeated message id once across content blocks', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  const block = (text: string) => line({ type: 'assistant', sessionId: launchUuid, requestId: 'req_1',
    message: { id: 'msg_1', content: [{ type: 'text', text }],
      usage: { input_tokens: 10, output_tokens: 5 } } })
  writeFileSync(join(folder, launchUuid + '.jsonl'), [
    block('one'), block('two'), block('three'),
    line({ type: 'assistant', sessionId: launchUuid, requestId: 'req_2',
      message: { id: 'msg_2', usage: { input_tokens: 1, output_tokens: 1 } } }),
  ].join(''))
  expect(usageFor(claude(), key, directory, { home }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(17) })
}))

test('Codex usage is the last total_token_usage in the exact launched id', () => withRoot(async (root) => {
  const directory = project(root)
  const codexHome = join(root, 'codex')
  const sessions = join(codexHome, 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'rollout-2026-12-03-a.jsonl'), [
    line({ timestamp: '2026-12-03T10:00:00Z', type: 'session_meta', payload: {
      id: launchUuid, cwd: directory, timestamp: '2026-12-03T10:00:00Z',
    } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 100 },
    } } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 321 },
    } } }),
  ].join(''))
  expect(usageFor(codex, key, directory, { home: root, env: { CODEX_HOME: codexHome } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(321) })
}))

test('Codex exact id wins over a later cwd rollout, and an empty exact id stays NotReported', () => withRoot(async (root) => {
  const directory = project(root)
  const sessions = join(root, '.codex', 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  const rollout = (name: string, id: string, cwd: string, at: number, tokens?: number) => writeFileSync(join(sessions, name), [
    line({ timestamp: new Date(at).toISOString(), type: 'session_meta', payload: {
      id, cwd, timestamp: new Date(at).toISOString(),
    } }),
    ...(tokens === undefined ? [] : [line({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: tokens },
    } } })]),
  ].join(''))
  const t0 = Date.now() - 600_000
  rollout('rollout-exact.jsonl', launchUuid, directory, t0, 100)
  rollout('rollout-later.jsonl', 'later', directory, t0 + 120_000, 9999)
  expect(usageFor(codex, key, directory, { home: root, since: t0, until: t0 + 300_000 }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(100) })
  rmSync(join(sessions, 'rollout-exact.jsonl'))
  rollout('rollout-empty.jsonl', launchUuid, directory, t0)
  expect(usageFor(codex, key, directory, { home: root, since: t0, until: t0 + 300_000 }))
    .toEqual({ _tag: 'NotReported' })
}))

test('Codex cwd fallback is bounded and refuses multiple candidates', () => withRoot(async (root) => {
  const directory = project(root)
  const sessions = join(root, '.codex', 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  const rollout = (name: string, id: string, cwd: string, at: number, tokens: number) => writeFileSync(join(sessions, name), [
    line({ timestamp: new Date(at).toISOString(), type: 'session_meta', payload: {
      id, cwd, timestamp: new Date(at).toISOString(),
    } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: tokens },
    } } }),
  ].join(''))
  const t0 = Date.now() - 600_000
  rollout('rollout-a.jsonl', 'a', directory, t0, 100)
  rollout('rollout-b.jsonl', 'b', directory, t0 + 120_000, 9999)
  // The bounded window ends before the later rollout starts.
  expect(usageFor(codex, key, directory, { home: root, since: t0, until: t0 + 60_000 }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(100) })
  // Without an end bound the later rollout is another candidate: ambiguous, not 9999.
  expect(usageFor(codex, key, directory, { home: root, since: t0 })).toEqual({ _tag: 'NotReported' })
  const t1 = Date.now()
  rollout('rollout-c.jsonl', 'c', directory, t1, 333)
  rollout('rollout-d.jsonl', 'd', directory, t1 + 1_000, 444)
  expect(usageFor(codex, key, directory, { home: root, since: t1, until: t1 + 5_000 }))
    .toEqual({ _tag: 'NotReported' })
}))

test('Codex ignores a malformed rollout and an empty total', () => withRoot(async (root) => {
  const directory = project(root)
  const sessions = join(root, '.codex', 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'rollout-bad.jsonl'), 'not json\n')
  expect(usageFor(codex, key, directory, { home: root, since: 0 })).toEqual({ _tag: 'NotReported' })
  writeFileSync(join(sessions, 'rollout-empty-total.jsonl'), [
    line({ timestamp: new Date().toISOString(), type: 'session_meta', payload: {
      id: launchUuid, cwd: directory, timestamp: new Date().toISOString(),
    } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 'lots' },
    } } }),
  ].join(''))
  expect(usageFor(codex, key, directory, { home: root, since: 0 })).toEqual({ _tag: 'NotReported' })
}))

const opencodeDb = (root: string) => {
  const data = join(root, 'data')
  const directory = join(data, 'opencode')
  mkdirSync(directory, { recursive: true })
  const file = join(directory, 'opencode.db')
  const database = new Database(file)
  database.exec('CREATE TABLE session_message (session_id TEXT, type TEXT, data TEXT)')
  return { data, file, database }
}

test('opencode usage sums every assistant token field for the launched uuid', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, database } = opencodeDb(root)
  const suffix = key.slice('session:'.length)
  const insert = database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
  insert.run(launchUuid, 'assistant', JSON.stringify({
    tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } },
  }))
  insert.run(suffix, 'assistant', JSON.stringify({ tokens: { input: 1 } }))
  insert.run(key, 'assistant', JSON.stringify({ tokens: { output: 6 } }))
  insert.run(launchUuid, 'user', JSON.stringify({ tokens: { input: 1000 } }))
  database.close()
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(31) })
}))

test('opencode leaves the source DB, WAL and SHM bytes unchanged', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, file, database: setup } = opencodeDb(root)
  setup.close()
  const writer = new Database(file)
  writer.exec('PRAGMA journal_mode = WAL')
  writer.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
    .run(launchUuid, 'assistant', JSON.stringify({ tokens: { input: 7, output: 2 } }))
  const parts = [file, file + '-wal', file + '-shm']
  expect(parts.every(existsSync)).toBe(true)
  // A read-only connection may update the SHM lock bytes; the database and WAL are not written.
  const before = [file, file + '-wal'].map(hash)
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(9) })
  expect([file, file + '-wal'].map(hash)).toEqual(before)
  expect(existsSync(file + '-shm')).toBe(true)
  writer.close()
}))

test('opencode reads the store in place and writes no copy anywhere', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, file, database } = opencodeDb(root)
  database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
    .run(launchUuid, 'assistant', JSON.stringify({ tokens: { input: 4, output: 6 } }))
  database.close()
  const tree = (dir: string): string[] => {
    const found: string[] = []
    const walk = (current: string) => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const path = join(current, entry.name)
        found.push(path)
        if (entry.isDirectory()) walk(path)
      }
    }
    walk(dir)
    return found.sort()
  }
  const before = tree(root)
  const hashes = [file, file + '-wal', file + '-shm'].map(hash)
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(10) })
  expect(tree(root)).toEqual(before)
  expect([file, file + '-wal', file + '-shm'].map(hash)).toEqual(hashes)
}))

test('opencode creates no transient temp or cwd copy during the read', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, database } = opencodeDb(root)
  database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
    .run(launchUuid, 'assistant', JSON.stringify({ tokens: { input: 4, output: 6 } }))
  database.close()
  const temp = join(root, 'temp')
  const cwd = join(root, 'cwd')
  mkdirSync(temp, { recursive: true })
  mkdirSync(cwd, { recursive: true })
  const previousCwd = process.cwd()
  const previousTmp = process.env.TMPDIR
  const created: string[] = []
  const watchers = [temp, cwd].map((dir) => watch(dir, { persistent: false }, (_event, name) => {
    if (name) created.push(join(dir, String(name)))
  }))
  process.chdir(cwd)
  process.env.TMPDIR = temp
  try {
    expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
      .toEqual({ _tag: 'Reported', tokens: TokenCount.make(10) })
    // Give the watch callbacks a turn; the pre-fix reader's mkdtemp copy would appear here
    // and be deleted before an after-the-fact tree snapshot could see it.
    await Bun.sleep(100)
    expect(created).toEqual([])
  } finally {
    for (const watcher of watchers) watcher.close()
    process.chdir(previousCwd)
    if (previousTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previousTmp
  }
}))

test('opencode falls back to NotReported when the store cannot be opened read-only', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, file, database } = opencodeDb(root)
  database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
    .run(launchUuid, 'assistant', JSON.stringify({ tokens: { input: 1 } }))
  database.close()
  if (process.getuid?.() === 0) return
  chmodSync(file, 0o000)
  try {
    expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
      .toEqual({ _tag: 'NotReported' })
  } finally {
    chmodSync(file, 0o600)
  }
}))

test('opencode ignores another session, absent, malformed and empty usage', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, file, database } = opencodeDb(root)
  const insert = database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
  insert.run('other', 'assistant', JSON.stringify({ tokens: { input: 1 } }))
  insert.run(launchUuid, 'assistant', JSON.stringify({ tokens: {} }))
  database.close()
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'NotReported' })
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: join(root, 'none') } }))
    .toEqual({ _tag: 'NotReported' })
  writeFileSync(file, 'not a database')
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'NotReported' })
}))

test('an unknown CLI is NotReported even when the subscription names a provider', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, launchUuid + '.jsonl'),
    line({ type: 'assistant', sessionId: launchUuid, message: { usage: { input_tokens: 8 } } }))
  expect(usageFor(withLaunch('agent {prompt}'), key, directory, { home })).toEqual({ _tag: 'NotReported' })
  expect(usageFor(withLaunch('agent {prompt}'), key, directory, { home, provider: 'Claude Code' }))
    .toEqual({ _tag: 'NotReported' })
}))

test('a Thread reads its native Claude id from the T3 Code state and sums the transcript', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const native = 'native-claude'
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, native + '.jsonl'), [
    line({ type: 'assistant', sessionId: native, message: { usage: { input_tokens: 4, output_tokens: 3 } } }),
    line({ type: 'assistant', sessionId: native, message: { usage: { input_tokens: 5, output_tokens: 2 } } }),
  ].join(''))
  const db = t3State(home, [{ thread: 'thread-1', native, provider: 'claude' }])
  try {
    expect(threadUsageFor(claude(), key, 'thread-1', directory, {
      home, env: { HOME: home, T3CODE_HOME: join(home, '.t3') },
    })).toEqual({ _tag: 'Reported', tokens: TokenCount.make(14) })
  } finally { db.close() }
}))

test('a Thread reads its native Codex id from the T3 Code state and sums the rollout', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const native = 'native-codex'
  const session = join(home, '.codex', 'sessions', '2026', '12', '07')
  mkdirSync(session, { recursive: true })
  writeFileSync(join(session, 'rollout-2026-12-07T00-00-00-' + native + '.jsonl'), [
    line({ timestamp: '2026-12-07T00:00:00.000Z', type: 'session_meta',
      payload: { id: native, cwd: directory, timestamp: '2026-12-07T00:00:00.000Z' } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 33 } } } }),
  ].join(''))
  const db = t3State(home, [{ thread: 'thread-2', native, provider: 'codex' }])
  try {
    expect(threadUsageFor(codex, key, 'thread-2', directory, {
      home, env: { HOME: home, T3CODE_HOME: join(home, '.t3') },
    })).toEqual({ _tag: 'Reported', tokens: TokenCount.make(33) })
  } finally { db.close() }
}))

test('a missing store, missing row, ambiguous native id or unknown provider is NotReported', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const env = { HOME: home, T3CODE_HOME: join(home, '.t3') }
  expect(threadUsageFor(claude(), key, 'thread-1', directory, { home, env })).toEqual({ _tag: 'NotReported' })
  const db = t3State(home, [
    { thread: 'thread-2', native: 'one', provider: 'claude' },
    { thread: 'thread-2', native: 'two', provider: 'claude' },
    { thread: 'thread-3', native: 'native', provider: 'opencode' },
  ])
  try {
    expect(threadUsageFor(claude(), key, 'thread-missing', directory, { home, env })).toEqual({ _tag: 'NotReported' })
    expect(threadUsageFor(claude(), key, 'thread-2', directory, { home, env })).toEqual({ _tag: 'NotReported' })
    expect(threadUsageFor(claude(), key, 'thread-3', directory, { home, env })).toEqual({ _tag: 'NotReported' })
    const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'one.jsonl'), line({ type: 'assistant', sessionId: 'one', message: { usage: { input_tokens: 9 } } }))
    expect(threadUsageFor(claude(), key, 'thread-2', directory, { home, env })).toEqual({ _tag: 'NotReported' })
  } finally { db.close() }
}))
