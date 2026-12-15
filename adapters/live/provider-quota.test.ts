import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { Quota } from '../../core/derived/project/quota.ts'
import {
  Address, LaunchText, ModelName, StaffSessionKey, Timestamp, WindowMinutes, WindowShare,
  type StaffSession,
} from '../../core/schema/project.ts'
import { providerSessionLaunchUuid } from '../../core/services/project.ts'
import {
  create, open, session as fixtureSession, staff as fixtureStaff, startSession, withJournal,
} from '../../src/store/project.probe.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { staffOf, staffedIn } from '../../core/schema/project.ts'
import {
  providerOfStaff, readProviderQuota, readStaffQuota,
} from './provider-quota.ts'

const nowText = '2026-12-16T10:00:00.000Z'
const now = Schema.decodeUnknownSync(Timestamp)(nowText)
const ts = (text: string) => Schema.decodeUnknownSync(Timestamp)(text)

const withRoot = async <A>(run: (root: string) => Promise<A>): Promise<A> => {
  const root = mkdtempSync(join(tmpdir(), 'provider-quota-'))
  try {
    return await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const expected = (windows: ReadonlyArray<{
  readonly minutes: number
  readonly used: number
  readonly resetsAt: string
}>): Quota => {
  const [first, ...rest] = windows.map(({ minutes, used, resetsAt }) => ({
    usageWindow: WindowMinutes.make(minutes),
    used: WindowShare.make(used),
    resetsAt: ts(resetsAt),
  }))
  if (first === undefined) throw new Error('A reported quota needs at least one window.')
  return { _tag: 'Reported', readAt: now, windows: [first, ...rest] }
}

const withLaunch = (launch: string, model = 'test-model'): typeof fixtureStaff => ({
  ...fixtureStaff,
  launch: LaunchText.make(launch),
  model: ModelName.make(model),
})

const claudeBody = {
  five_hour: { utilization: 25, resets_at: '2026-12-16T15:00:00.000Z' },
  seven_day: { utilization: 10, resets_at: '2026-12-22T00:00:00.000Z' },
}

const header = (status = 200, body: unknown = claudeBody) => {
  const calls: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = []
  const fetch = async (input: string | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return new Response(JSON.stringify(body), { status })
  }
  return { fetch, calls }
}

const writeCreds = (configDir: string, value: unknown, mode = 0o600) => {
  mkdirSync(configDir, { recursive: true })
  const file = join(configDir, '.credentials.json')
  writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode })
  return file
}

const futureExpiry = Date.parse('2026-12-17T00:00:00.000Z')
const claudeConfig = (root: string) => join(root, '.claude')
const claudeEnv = (root: string) => ({ HOME: root, CLAUDE_CONFIG_DIR: claudeConfig(root) })

const claudeExpected = () => expected([
  { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
  { minutes: 10080, used: 0.1, resetsAt: '2026-12-22T00:00:00.000Z' },
])

test('Claude reader converts the OAuth usage response into sorted quota windows', () =>
  withRoot(async (root) => {
    const config = join(root, 'custom-claude')
    writeCreds(config, { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const { fetch } = header()
    expect(await readProviderQuota('Claude', {
      home: root, env: { HOME: root, CLAUDE_CONFIG_DIR: config }, now, fetch,
    })).toEqual(claudeExpected())
  }))

test('Claude reader sends one GET with the bearer token to the usage endpoint', () =>
  withRoot(async (root) => {
    writeCreds(claudeConfig(root), { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const { fetch, calls } = header()
    await readProviderQuota('Claude', { home: root, env: claudeEnv(root), now, fetch })
    expect(calls).toEqual([{
      url: 'https://api.anthropic.com/api/oauth/usage',
      init: {
        method: 'GET',
        headers: {
          Authorization: 'Bearer claude-secret',
          Accept: 'application/json',
          'anthropic-beta': 'oauth-2025-04-20',
        },
      },
    }])
  }))

test('Claude reader returns Unavailable when credentials are missing', () =>
  withRoot(async (root) => {
    const { fetch, calls } = header()
    expect(await readProviderQuota('Claude', {
      home: root, env: { HOME: root }, now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
    expect(calls).toEqual([])
  }))

test('Claude reader returns Unavailable when credentials are malformed', () =>
  withRoot(async (root) => {
    const file = writeCreds(claudeConfig(root), '{"claudeAiOauth":')
    const { fetch, calls } = header()
    expect(await readProviderQuota('Claude', {
      home: root, env: claudeEnv(root), now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
    expect(calls).toEqual([])
    // A missing token is malformed too.
    writeFileSync(file, JSON.stringify({ claudeAiOauth: { expiresAt: futureExpiry } }))
    expect(await readProviderQuota('Claude', {
      home: root, env: claudeEnv(root), now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
  }))

test('Claude reader returns Unavailable when credentials are expired without calling the endpoint', () =>
  withRoot(async (root) => {
    writeCreds(claudeConfig(root), { claudeAiOauth: {
      accessToken: 'claude-secret', expiresAt: Date.parse('2026-12-16T09:59:59.000Z'),
    } })
    const { fetch, calls } = header()
    expect(await readProviderQuota('Claude', {
      home: root, env: claudeEnv(root), now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
    expect(calls).toEqual([])
  }))

test('Claude reader returns Unavailable on an unauthorized response', () =>
  withRoot(async (root) => {
    writeCreds(claudeConfig(root), { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const { fetch, calls } = header(401, claudeBody)
    expect(await readProviderQuota('Claude', {
      home: root, env: claudeEnv(root), now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
    expect(calls).toHaveLength(1)
  }))

test('Claude reader returns Unavailable on a malformed response', () =>
  withRoot(async (root) => {
    writeCreds(claudeConfig(root), { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const { fetch } = header(200, {
      five_hour: { utilization: 'lots', resets_at: '2026-12-16T15:00:00.000Z' },
      seven_day: { utilization: 10, resets_at: 'not a time' },
    })
    expect(await readProviderQuota('Claude', {
      home: root, env: claudeEnv(root), now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
  }))

test('Claude reader returns Unavailable when the endpoint throws', () =>
  withRoot(async (root) => {
    writeCreds(claudeConfig(root), { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const fetch = async (): Promise<never> => { throw new Error('offline') }
    expect(await readProviderQuota('Claude', {
      home: root, env: claudeEnv(root), now, fetch,
    })).toEqual({ _tag: 'Unavailable' })
  }))

test('Claude reader leaves its config folder byte-for-byte unchanged', () =>
  withRoot(async (root) => {
    const config = claudeConfig(root)
    const file = writeCreds(config, { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const before = readFileSync(file)
    const entries = readdirSync(config).sort()
    const { fetch } = header()
    await readProviderQuota('Claude', { home: root, env: claudeEnv(root), now, fetch })
    expect(readFileSync(file)).toEqual(before)
    expect(readdirSync(config).sort()).toEqual(entries)
    expect(createHash('sha256').update(readFileSync(file)).digest('hex'))
      .toBe(createHash('sha256').update(before).digest('hex'))
  }))

test('Claude reader never exposes the credential in logs or its result', () =>
  withRoot(async (root) => {
    writeCreds(claudeConfig(root), { claudeAiOauth: { accessToken: 'secret-marker-123', expiresAt: futureExpiry } })
    const { fetch } = header()
    const logged: unknown[] = []
    const original = { log: console.log, info: console.info, warn: console.warn, error: console.error }
    console.log = (...args: unknown[]) => { logged.push(args) }
    console.info = (...args: unknown[]) => { logged.push(args) }
    console.warn = (...args: unknown[]) => { logged.push(args) }
    console.error = (...args: unknown[]) => { logged.push(args) }
    try {
      const quota = await readProviderQuota('Claude', {
        home: root, env: claudeEnv(root), now, fetch,
      })
      expect(quota._tag).toBe('Reported')
      expect(JSON.stringify(quota)).not.toContain('secret-marker-123')
    } finally {
      console.log = original.log
      console.info = original.info
      console.warn = original.warn
      console.error = original.error
    }
    expect(logged).toEqual([])
  }))

const codexRolloutFile = (
  codexHome: string, name: string, rows: readonly unknown[],
) => {
  const folder = join(codexHome, 'sessions', '2026', '12', '16')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, name), rows.map((row) => JSON.stringify(row) + '\n').join(''))
}

const rolloutMeta = (id: string, cwd: string, timestamp = '2026-12-16T09:55:00.000Z') => ({
  timestamp, type: 'session_meta', payload: { id, cwd, timestamp },
})
const tokenCount = (rateLimits: unknown, timestamp = '2026-12-16T09:56:00.000Z') => ({
  timestamp, type: 'event_msg', payload: {
    type: 'token_count', info: { total_token_usage: { total_tokens: 12 } }, rate_limits: rateLimits,
  },
})

const codexHome = (root: string) => join(root, '.codex')
const codexEnv = (root: string) => ({ HOME: root, CODEX_HOME: codexHome(root) })
const epoch = (text: string) => Math.floor(Date.parse(text) / 1000)

test('Codex reader converts the last token_count rate limits into sorted windows', () =>
  withRoot(async (root) => {
    const directory = join(root, 'project')
    mkdirSync(directory, { recursive: true })
    const uuid = String(providerSessionLaunchUuid(fixtureSession.key))
    codexRolloutFile(codexHome(root), 'rollout-1.jsonl', [
      rolloutMeta(uuid, directory),
      tokenCount({ primary: { used_percent: 87, window_minutes: 300, resets_at: epoch('2026-12-16T15:00:00.000Z') },
        secondary: { used_percent: 47, window_minutes: 10080, resets_at: epoch('2026-12-22T00:00:00.000Z') } }),
      tokenCount({ primary: { used_percent: 10, window_minutes: 300, resets_at: epoch('2026-12-16T16:00:00.000Z') },
        secondary: { used_percent: 5, window_minutes: 10080, resets_at: epoch('2026-12-23T00:00:00.000Z') } }),
    ])
    expect(await readProviderQuota('Codex', {
      home: root, env: codexEnv(root), now, directory, session: fixtureSession,
    })).toEqual(expected([
      { minutes: 300, used: 0.1, resetsAt: '2026-12-16T16:00:00.000Z' },
      { minutes: 10080, used: 0.05, resetsAt: '2026-12-23T00:00:00.000Z' },
    ]))
  }))

test('Codex reader converts rate limit percentages and reset epochs into quota windows', () =>
  withRoot(async (root) => {
    const directory = join(root, 'project')
    mkdirSync(directory, { recursive: true })
    codexRolloutFile(codexHome(root), 'rollout-1.jsonl', [
      rolloutMeta('codex-id', directory),
      tokenCount({
        primary: { used_percent: 87.5, window_minutes: 300, resets_at: epoch('2026-12-16T15:00:00.000Z') },
        secondary: { used_percent: 47, window_minutes: 10080, resets_at: epoch('2026-12-22T00:00:00.000Z') },
      }),
    ])
    expect(await readProviderQuota('Codex', {
      home: root, env: codexEnv(root), now, directory,
    })).toEqual(expected([
      { minutes: 300, used: 0.875, resetsAt: '2026-12-16T15:00:00.000Z' },
      { minutes: 10080, used: 0.47, resetsAt: '2026-12-22T00:00:00.000Z' },
    ]))
  }))

test('Codex reader picks the newest rollout for the project directory when no session id is given', () =>
  withRoot(async (root) => {
    const directory = join(root, 'project')
    mkdirSync(directory, { recursive: true })
    codexRolloutFile(codexHome(root), 'rollout-old.jsonl', [
      rolloutMeta('old', directory, '2026-12-16T08:00:00.000Z'),
      tokenCount({ primary: { used_percent: 10, window_minutes: 300, resets_at: epoch('2026-12-16T15:00:00.000Z') } }),
    ])
    codexRolloutFile(codexHome(root), 'rollout-new.jsonl', [
      rolloutMeta('new', directory, '2026-12-16T09:00:00.000Z'),
      tokenCount({ primary: { used_percent: 60, window_minutes: 300, resets_at: epoch('2026-12-16T15:00:00.000Z') } }),
    ])
    expect(await readProviderQuota('Codex', {
      home: root, env: codexEnv(root), now, directory,
    })).toEqual(expected([
      { minutes: 300, used: 0.6, resetsAt: '2026-12-16T15:00:00.000Z' },
    ]))
  }))

test('Codex reader returns Unavailable when no rollout exists', () =>
  withRoot(async (root) => {
    expect(await readProviderQuota('Codex', {
      home: root, env: codexEnv(root), now, directory: join(root, 'project'),
    })).toEqual({ _tag: 'Unavailable' })
  }))

test('Codex reader returns Unavailable for malformed rate limits', () =>
  withRoot(async (root) => {
    const directory = join(root, 'project')
    mkdirSync(directory, { recursive: true })
    codexRolloutFile(codexHome(root), 'rollout-bad.jsonl', [
      rolloutMeta('bad', directory),
      tokenCount({ primary: { used_percent: '87', window_minutes: 300, resets_at: epoch('2026-12-16T15:00:00.000Z') } }),
    ])
    expect(await readProviderQuota('Codex', {
      home: root, env: codexEnv(root), now, directory,
    })).toEqual({ _tag: 'Unavailable' })
  }))

const t3State = (root: string, rows: ReadonlyArray<{
  readonly thread: string
  readonly native: string
  readonly provider: string
  readonly driver?: string
}>) => {
  const folder = join(root, '.t3', 'userdata')
  mkdirSync(folder, { recursive: true })
  const db = new Database(join(folder, 'statev2.sqlite'))
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`CREATE TABLE orchestration_v2_projection_provider_threads (
    provider_thread_id TEXT PRIMARY KEY, thread_id TEXT, owner_node_id TEXT, provider TEXT NOT NULL,
    provider_session_id TEXT, status TEXT NOT NULL, first_run_ordinal INTEGER, last_run_ordinal INTEGER,
    updated_at TEXT NOT NULL, payload_json TEXT NOT NULL, driver TEXT, provider_instance_id TEXT)`)
  const insert = db.prepare(`INSERT INTO orchestration_v2_projection_provider_threads
    (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver)
    VALUES (?, ?, ?, 'active', '2026-12-16T00:00:00.000Z', ?, ?)`)
  for (const [index, row] of rows.entries())
    insert.run('provider-thread-' + index, row.thread, row.provider,
      JSON.stringify({ nativeThreadRef: { nativeId: row.native, strength: 'strong' } }), row.driver ?? null)
  return db
}

const threadSession = (thread: string): StaffSession => ({
  ...fixtureSession,
  address: {
    _tag: 'Thread',
    thread: Address.Thread.make(thread),
    environment: Address.Environment.make('env-1'),
  },
})

const t3Env = (root: string, extra: Readonly<Record<string, string>> = {}) => ({
  HOME: root, T3CODE_HOME: join(root, '.t3'), ...extra,
})

const t3Cache = (root: string, name: string, body: unknown) => {
  const folder = join(root, '.t3', 'caches')
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, name + '.json'), JSON.stringify(body))
}

test('T3 reader converts the T3 Code provider cache usage limits', () =>
  withRoot(async (root) => {
    const db = t3State(root, [{ thread: 'thread-cache', native: 'native-claude', provider: 'claudeAgent' }])
    t3Cache(root, 'claudeAgent', { usageLimits: { checkedAt: '2026-12-16T09:50:00.000Z', windows: [
      { id: 'seven_day', windowDurationMins: 10080, usedPercent: 18, resetsAt: '2026-12-22T00:00:00.000Z' },
      { id: 'five_hour', windowDurationMins: 300, usedPercent: 7, resetsAt: '2026-12-16T15:00:00.000Z' },
    ] } })
    try {
      expect(await readProviderQuota('T3', {
        home: root, env: t3Env(root), now, session: threadSession('thread-cache'),
      })).toEqual(expected([
        { minutes: 300, used: 0.07, resetsAt: '2026-12-16T15:00:00.000Z' },
        { minutes: 10080, used: 0.18, resetsAt: '2026-12-22T00:00:00.000Z' },
      ]))
    } finally { db.close() }
  }))

test('T3 reader falls back to the native Codex rollout when the T3 cache has no usage limits', () =>
  withRoot(async (root) => {
    const db = t3State(root, [{ thread: 'thread-codex', native: 'native-codex', provider: 'codex', driver: 'codex' }])
    const directory = join(root, 'project')
    mkdirSync(directory, { recursive: true })
    codexRolloutFile(codexHome(root), 'rollout-codex.jsonl', [
      rolloutMeta('native-codex', directory),
      tokenCount({
        primary: { used_percent: 20, window_minutes: 300, resets_at: epoch('2026-12-16T15:00:00.000Z') },
      }),
    ])
    t3Cache(root, 'codex', { usageLimits: { windows: [] } })
    try {
      expect(await readProviderQuota('T3', {
        home: root, env: t3Env(root, { CODEX_HOME: codexHome(root) }), now, directory,
        session: threadSession('thread-codex'),
      })).toEqual(expected([
        { minutes: 300, used: 0.2, resetsAt: '2026-12-16T15:00:00.000Z' },
      ]))
    } finally { db.close() }
  }))

test('T3 reader falls back to the native Claude endpoint when the T3 cache is absent', () =>
  withRoot(async (root) => {
    const db = t3State(root, [{ thread: 'thread-claude', native: 'native-claude', provider: 'claudeAgent', driver: 'claudeAgent' }])
    const config = claudeConfig(root)
    writeCreds(config, { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const { fetch, calls } = header()
    try {
      expect(await readProviderQuota('T3', {
        home: root, env: t3Env(root, { CLAUDE_CONFIG_DIR: config }), now, fetch,
        session: threadSession('thread-claude'),
      })).toEqual(claudeExpected())
      expect(calls).toHaveLength(1)
    } finally { db.close() }
  }))

test('T3 reader returns Unavailable when the thread has no local provider source', () =>
  withRoot(async (root) => {
    const db = t3State(root, [{ thread: 'thread-opencode', native: 'native-open', provider: 'opencode' }])
    try {
      expect(await readProviderQuota('T3', {
        home: root, env: t3Env(root), now, session: threadSession('thread-opencode'),
      })).toEqual({ _tag: 'Unavailable' })
    } finally { db.close() }
  }))

test('T3 reader returns Unavailable when the thread state is missing', () =>
  withRoot(async (root) => {
    expect(await readProviderQuota('T3', {
      home: root, env: t3Env(root), now, session: threadSession('thread-missing'),
    })).toEqual({ _tag: 'Unavailable' })
  }))

test('providerOfStaff maps a Claude launch template to Claude', () => {
  expect(providerOfStaff(withLaunch('claude --model {model} --session-id {session} {prompt}')))
    .toBe('Claude')
})

test('providerOfStaff maps a Codex launch template to Codex', () => {
  expect(providerOfStaff(withLaunch('codex --model {model} {prompt}'))).toBe('Codex')
})

test('providerOfStaff maps a T3 thread session to T3', () => {
  expect(providerOfStaff(withLaunch('claude --model {model} {prompt}'), threadSession('thread-1'))).toBe('T3')
})

test('providerOfStaff leaves an opencode launch without a provider', () => {
  expect(providerOfStaff(withLaunch('opencode run --session {session} {prompt}', 'claude-sonnet-4'))).toBeUndefined()
})

test('providerOfStaff falls back to the model when the launch names no CLI', () => {
  expect(providerOfStaff({ launch: 'agent {prompt}', model: 'claude-sonnet-4' })).toBe('Claude')
})

test('readStaffQuota reads the provider of the staff member latest session', () =>
  withRoot(async (root) => {
    const claude = withLaunch('claude --model {model} --session-id {session} {prompt}')
    const config = claudeConfig(root)
    writeCreds(config, { claudeAiOauth: { accessToken: 'claude-secret', expiresAt: futureExpiry } })
    const { fetch } = header()
    const project = await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal, [], claude)
      yield* startSession(journal, created.state, {
        key: StaffSessionKey.make('session:' + '3'.repeat(32)),
        staff: claude.key,
        address: { _tag: 'Pane', id: Address.Pane.make('%1') },
        staffedIn: staffedIn(created.state),
      })
      return yield* readOpenProject(journal)
    }))))
    const member = staffOf(project, project.roles.host.key)
    expect(member).toBeDefined()
    expect(await readStaffQuota(project, member!, {
      directory: root, home: root, env: { HOME: root, CLAUDE_CONFIG_DIR: config }, now, fetch,
    })).toEqual(claudeExpected())
  }))
