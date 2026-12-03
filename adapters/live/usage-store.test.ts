import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LaunchText, StaffSessionKey, TokenCount, type Of, type Staff } from '../../core/schema/project.ts'
import { providerSessionUuid } from '../../core/services/project.ts'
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
const uuid = String(providerSessionUuid(key))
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
  options: Parameters<typeof readSessionUsage>[2] = {},
) => readSessionUsage({ ...live, key: at, staff: member }, directory, options)

test('Claude Code usage is the four billed fields summed across the launched session file', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, uuid + '.jsonl'), [
    line({ type: 'assistant', sessionId: uuid, message: { usage: {
      input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 2, cache_read_input_tokens: 3,
    } } }),
    line({ type: 'assistant', sessionId: uuid, message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
    line({ type: 'user', message: { content: 'no usage here' } }),
  ].join(''))
  expect(usageFor(claude(), key, directory, { home, env: { HOME: home } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(22) })
}))

test('Claude Code also matches a line sessionId in a differently named file', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, 'notes.jsonl'),
    line({ type: 'assistant', sessionId: uuid, message: { usage: { input_tokens: 4, output_tokens: 1 } } }))
  expect(usageFor(claude(), key, directory, { home }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(5) })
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
  writeFileSync(join(folder, uuid + '.jsonl'), '{not json\n{"sessionId":"' + uuid + '","message":{"usage":\n')
  expect(usageFor(claude(), key, directory, { home })).toEqual({ _tag: 'NotReported' })
}))

test('Codex usage is the last total_token_usage in the rollout with the launched id', () => withRoot(async (root) => {
  const directory = project(root)
  const codexHome = join(root, 'codex')
  const sessions = join(codexHome, 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'rollout-2026-12-03-a.jsonl'), [
    line({ timestamp: '2026-12-03T10:00:00Z', type: 'session_meta', payload: {
      id: uuid, cwd: directory, timestamp: '2026-12-03T10:00:00Z',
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

test('Codex falls back to the project cwd inside the session start window', () => withRoot(async (root) => {
  const directory = project(root)
  const sessions = join(root, '.codex', 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  const rollout = (name: string, id: string, cwd: string, at: string) => writeFileSync(join(sessions, name), [
    line({ timestamp: at, type: 'session_meta', payload: { id, cwd, timestamp: at } }),
    line({ type: 'event_msg', payload: { type: 'token_count', info: {
      total_token_usage: { total_tokens: 77 },
    } } }),
  ].join(''))
  const now = Date.now()
  rollout('rollout-2026-12-03-early.jsonl', 'early', directory, new Date(now - 600_000).toISOString())
  rollout('rollout-2026-12-03-window.jsonl', 'window', directory, new Date(now - 1_000).toISOString())
  rollout('rollout-2026-12-03-other.jsonl', 'other', join(root, 'elsewhere'), new Date(now - 1_000).toISOString())
  expect(usageFor(codex, key, directory, { home: root, since: now - 5_000 }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(77) })
  expect(usageFor(codex, key, directory, { home: root, since: now + 60_000 })).toEqual({ _tag: 'NotReported' })
  expect(usageFor(codex, key, directory, { home: join(root, 'none'), since: now - 5_000 }))
    .toEqual({ _tag: 'NotReported' })
}))

test('Codex ignores a malformed rollout', () => withRoot(async (root) => {
  const directory = project(root)
  const sessions = join(root, '.codex', 'sessions', '2026', '12', '03')
  mkdirSync(sessions, { recursive: true })
  writeFileSync(join(sessions, 'rollout-bad.jsonl'), 'not json\n')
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

test('opencode usage sums every assistant token field for the launched id', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, database } = opencodeDb(root)
  const suffix = key.slice('session:'.length)
  const insert = database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
  insert.run(key, 'assistant', JSON.stringify({
    tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } },
  }))
  insert.run(suffix, 'assistant', JSON.stringify({ tokens: { input: 1 } }))
  insert.run(uuid, 'assistant', JSON.stringify({ tokens: { output: 6 } }))
  insert.run(uuid, 'user', JSON.stringify({ tokens: { input: 1000 } }))
  database.close()
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(31) })
}))

test('opencode ignores another session, an absent store and a malformed database', () => withRoot(async (root) => {
  const directory = project(root)
  const { data, file, database } = opencodeDb(root)
  database.prepare('INSERT INTO session_message (session_id, type, data) VALUES (?, ?, ?)')
    .run('other', 'assistant', JSON.stringify({ tokens: { input: 1 } }))
  database.close()
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'NotReported' })
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: join(root, 'none') } }))
    .toEqual({ _tag: 'NotReported' })
  writeFileSync(file, 'not a database')
  expect(usageFor(opencode, key, directory, { home: root, env: { XDG_DATA_HOME: data } }))
    .toEqual({ _tag: 'NotReported' })
}))

test('an unknown launch is NotReported, and the subscription provider is the fallback', () => withRoot(async (root) => {
  const directory = project(root)
  const home = join(root, 'home')
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, uuid + '.jsonl'),
    line({ type: 'assistant', sessionId: uuid, message: { usage: { input_tokens: 8 } } }))
  expect(usageFor(withLaunch('agent {prompt}'), key, directory, { home })).toEqual({ _tag: 'NotReported' })
  expect(usageFor(withLaunch('agent {prompt}'), key, directory, { home, provider: 'Claude Code' }))
    .toEqual({ _tag: 'Reported', tokens: TokenCount.make(8) })
}))
