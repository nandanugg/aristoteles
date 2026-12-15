// The CLI's own local session store, read for a session's measured usage at Paused/Ended.
// This module only reads: it never writes a provider store, and it never adds a journal record.
// An absent, unreadable or unmatched store is NotReported; the checked session action carries
// the answer and the one usage derivation reads the observation.
import { Database } from 'bun:sqlite'
import {
  closeSync, existsSync, openSync, readSync, readdirSync, statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  Name, TokenCount,
  type Of, type Staff, type StaffSession, type Usage,
} from '../../core/schema/project.ts'
import { providerSessionLaunchUuid } from '../../core/services/project.ts'

const NotReported: Usage = { _tag: 'NotReported' }
const reported = (tokens: number): Usage =>
  Number.isFinite(tokens) && tokens >= 0
    ? { _tag: 'Reported', tokens: TokenCount.make(Math.trunc(tokens)) }
    : NotReported

const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const numeric = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

// A usage object with no numeric field is a changed or empty format, not a measured zero.
const sumOf = (value: Readonly<Record<string, unknown>>, fields: readonly string[]): number | undefined => {
  let total = 0
  let present = false
  for (const field of fields) {
    if (!numeric(value[field])) continue
    total += value[field]
    present = true
  }
  return present ? total : undefined
}

// Claude Code encodes a project's working directory as its folder name by replacing every
// character outside [A-Za-z0-9] with a dash.
export const claudeProjectFolder = (directory: string): string =>
  resolve(directory).replace(/[^A-Za-z0-9]/gu, '-')

// Stream a JSONL store one line at a time and visit only the fields the reader needs. The
// chunk and one partial line are the whole in-memory footprint: no conversation line is
// retained and the file is never read whole.
const forEachJsonLine = (file: string, visit: (entry: unknown) => void): void => {
  let descriptor: number
  try {
    descriptor = openSync(file, 'r')
  } catch {
    return
  }
  const buffer = Buffer.allocUnsafe(64 * 1024)
  const decoder = new StringDecoder('utf8')
  let carry = ''
  const line = (text: string) => {
    if (!text.trim()) return
    try {
      visit(JSON.parse(text))
    } catch {}
  }
  try {
    for (;;) {
      let bytes: number
      try {
        bytes = readSync(descriptor, buffer, 0, buffer.length, null)
      } catch {
        return
      }
      if (bytes === 0) break
      const text = carry + decoder.write(buffer.subarray(0, bytes))
      let start = 0
      for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
        line(text.slice(start, end))
        start = end + 1
      }
      carry = text.slice(start)
    }
    carry += decoder.end()
    line(carry)
  } finally {
    closeSync(descriptor)
  }
}

const jsonlFiles = (directory: string): readonly string[] => {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return []
  }
}

// Claude Code's billing fields per assistant message. `total_tokens` is the provider's own
// total when it appears; otherwise input, output, cache creation and cache read are summed.
// Cache creation and cache read are billed, so both count.
const claudeAmount = (usage: Readonly<Record<string, unknown>>): number | undefined => {
  if (numeric(usage.total_tokens)) return usage.total_tokens
  return sumOf(usage, [
    'input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens',
  ])
}

// Claude Code stores each session as `<launch-uuid>.jsonl` under
// `$CLAUDE_CONFIG_DIR/projects/<encoded-cwd>/` (default ~/.claude). The named file is the
// session's own file; only its lines whose `sessionId` is this launch are summed, so a
// foreign line in it is ignored. Other files are only a fallback while no named file exists,
// and even then only matching `sessionId` lines count. That keeps the file-name and line
// matches from double counting.
const claudeUsage = (configDir: string, directory: string, nativeId: string): Usage => {
  const folder = join(configDir, 'projects', claudeProjectFolder(directory))
  const names = jsonlFiles(folder)
  const canonical = names.filter((name) => name === nativeId + '.jsonl')
  const candidates = canonical.length ? canonical : names
  // One assistant message is written once per content block, each repeating the same usage
  // under the same message id. Count the id (with its request) once, across the candidates.
  const counted = new Set<string>()
  let total = 0
  let found = false
  for (const name of candidates) {
    forEachJsonLine(join(folder, name), (entry) => {
      if (!record(entry) || entry.sessionId !== nativeId) return
      if (!record(entry.message) || !record(entry.message.usage)) return
      const messageId = typeof entry.message.id === 'string' ? entry.message.id : undefined
      const identity = messageId === undefined ? undefined
        : (typeof entry.requestId === 'string' ? entry.requestId : '') + '\0' + messageId
      if (identity !== undefined && counted.has(identity)) return
      const amount = claudeAmount(entry.message.usage)
      if (amount === undefined) return
      if (identity !== undefined) counted.add(identity)
      total += amount
      found = true
    })
  }
  return found ? reported(total) : NotReported
}

const rolloutFiles = (directory: string): readonly string[] => {
  let entries
  try {
    entries = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) files.push(...rolloutFiles(path))
    else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) files.push(path)
  }
  return files
}

// The fields a rollout reader needs: identity and window bounds for usage, and the last
// token_count's rate limits for quota. The raw rate limits stay unknown here; the quota
// reader validates the provider shape.
const rolloutOf = (file: string) => {
  let start: number | undefined
  let id: string | undefined
  let cwd: string | undefined
  let tokens: number | undefined
  let rateLimits: unknown
  forEachJsonLine(file, (entry) => {
    if (!record(entry)) return
    if (start === undefined && typeof entry.timestamp === 'string') {
      const at = Date.parse(entry.timestamp)
      if (Number.isFinite(at)) start = at
    }
    const payload = record(entry.payload) ? entry.payload : undefined
    if (!payload) return
    if (entry.type === 'session_meta') {
      if (typeof payload.id === 'string') id = payload.id
      if (typeof payload.cwd === 'string') cwd = payload.cwd
      if (typeof payload.timestamp === 'string') {
        const at = Date.parse(payload.timestamp)
        if (Number.isFinite(at)) start = at
      }
    }
    const info = record(payload.info) ? payload.info : undefined
    const totals = info && record(info.total_token_usage) ? info.total_token_usage : undefined
    if (payload.type === 'token_count') {
      if (totals && numeric(totals.total_tokens)) tokens = totals.total_tokens
      rateLimits = record(payload.rate_limits) ? payload.rate_limits : undefined
    }
  })
  if (start === undefined) {
    try {
      start = statSync(file).mtimeMs
    } catch {
      start = 0
    }
  }
  return { file, start, id, cwd, tokens, rateLimits }
}

const codexRollouts = (codexHome: string) =>
  rolloutFiles(join(codexHome, 'sessions')).map(rolloutOf)

const newestRollout = (rollouts: ReturnType<typeof codexRollouts>): ReturnType<typeof rolloutOf> | undefined =>
  [...rollouts].sort((left, right) => right.start - left.start || left.file.localeCompare(right.file))[0]

// Pick the rollout whose rate limits the quota reader reports: an exact launched id wins over
// the directory fallback; the directory window is bounded by both session ends, and two
// matches there are ambiguous rather than a guess. The raw rate limits stay unknown here.
export const codexRateLimits = (
  codexHome: string,
  wantedIds: readonly string[],
  directory: string | undefined,
  since: number | undefined,
  until: number | undefined,
): unknown => {
  const rollouts = codexRollouts(codexHome)
  const wanted = new Set(wantedIds)
  let chosen = wanted.size === 0 ? undefined : newestRollout(rollouts.filter((rollout) =>
    rollout.id !== undefined && wanted.has(rollout.id)))
  if (chosen === undefined && directory !== undefined) {
    const resolved = resolve(directory)
    const matching = rollouts.filter((rollout) =>
      rollout.cwd !== undefined && resolve(rollout.cwd) === resolved)
    if (since !== undefined && until !== undefined) {
      const from = since - 5_000
      const bounded = matching.filter((rollout) =>
        Number.isFinite(rollout.start) && rollout.start >= from && rollout.start <= until)
      if (bounded.length === 1) chosen = bounded[0]
    } else {
      chosen = newestRollout(matching)
    }
  }
  if (chosen === undefined && wanted.size === 0 && directory === undefined)
    chosen = newestRollout(rollouts)
  return chosen?.rateLimits
}

// Codex stores rollouts under `$CODEX_HOME/sessions/**/rollout-*.jsonl` (default ~/.codex).
// `session_meta.payload.id` is the launched id: any exact id wins over the cwd fallback and
// is never displaced by a later rollout. The fallback is for the documented template that
// carries no id: one rollout whose cwd is this project and whose start lies in the session
// window [start, end]. Two cwd candidates are ambiguous and read NotReported rather than
// guessing a later or concurrent session. The last token_count carries the running total.
const codexUsage = (
  codexHome: string, directory: string, uuid: string, since: number | undefined, until: number | undefined,
): Usage => {
  const wanted = [uuid, 'session:' + uuid]
  const rollouts = codexRollouts(codexHome)
  const exact = rollouts
    .filter((rollout) => rollout.id !== undefined && wanted.includes(rollout.id))
    .sort((left, right) => right.start - left.start)[0]
  if (exact) return exact.tokens !== undefined ? reported(exact.tokens) : NotReported
  // A fallback without both ends is not a bounded window: do not guess a later rollout.
  if (since === undefined || until === undefined) return NotReported
  const from = since - 5_000
  const candidates = rollouts.filter((rollout) =>
    rollout.cwd !== undefined && resolve(rollout.cwd) === resolve(directory) &&
    Number.isFinite(rollout.start) && rollout.start >= from && rollout.start <= until)
  if (candidates.length !== 1) return NotReported
  return candidates[0]!.tokens !== undefined ? reported(candidates[0]!.tokens) : NotReported
}

const opencodePath = (home: string, env: Readonly<Record<string, string | undefined>>): string => {
  const data = env.XDG_DATA_HOME
  return data ? join(data, 'opencode', 'opencode.db') : join(home, '.local', 'share', 'opencode', 'opencode.db')
}

// opencode keeps `session_message` in a WAL SQLite database. The live store is opened
// read-only, in place: a direct readonly handle comes first, then SQLite's `mode=ro` and
// `immutable=1` URI modes when the WAL cannot be opened that way. No copy of the database or
// its WAL/SHM is made, and a store that cannot be opened read-only is NotReported. The query
// selects only the assistant tokens column, never a conversation column. The launched session
// is the journal key, its 32-hex suffix or the launch UUID.
const opencodeRows = (
  file: string, key: string, suffix: string, uuid: string,
): ReadonlyArray<{ readonly tokens?: unknown }> | undefined => {
  const query = "SELECT json_extract(data, '$.tokens') AS tokens FROM session_message " +
    "WHERE type = 'assistant' AND session_id IN (?, ?, ?)"
  const attempts = [
    () => new Database(file, { readonly: true }),
    () => new Database('file:' + file + '?mode=ro', { readonly: true }),
    () => new Database('file:' + file + '?immutable=1', { readonly: true }),
  ]
  for (const attempt of attempts) {
    let database: Database | undefined
    try {
      database = attempt()
      return database.query(query).all(key, suffix, uuid) as ReadonlyArray<{ readonly tokens?: unknown }>
    } catch {
      // A later URI mode may still open it read-only; the caller falls back to NotReported.
    } finally {
      try {
        database?.close()
      } catch {}
    }
  }
  return undefined
}

const opencodeUsage = (file: string, key: string, uuid: string): Usage => {
  if (!existsSync(file)) return NotReported
  const suffix = key.startsWith('session:') ? key.slice('session:'.length) : key
  const rows = opencodeRows(file, key, suffix, uuid)
  if (rows === undefined) return NotReported
  let total = 0
  let found = false
  for (const row of rows) {
    let tokens: unknown = row.tokens
    if (typeof tokens === 'string') {
      try {
        tokens = JSON.parse(tokens)
      } catch {
        continue
      }
    }
    if (!record(tokens)) continue
    const cache = record(tokens.cache) ? tokens.cache : undefined
    const sum = sumOf(tokens, ['input', 'output', 'reasoning'])
    const cached = cache ? sumOf(cache, ['read', 'write']) : undefined
    if (sum === undefined && cached === undefined) continue
    total += (sum ?? 0) + (cached ?? 0)
    found = true
  }
  return found ? reported(total) : NotReported
}

// A T3 Code thread names its provider's native session. The state store is a WAL database
// under ~/.t3/userdata: open it read-only in place at the SQLite `mode=ro` level (never
// `immutable`), and read only the native id and the provider that owns it. A missing table,
// unreadable row or more than one distinct native id is NotReported rather than a guess.
const threadRows = (
  file: string, threadId: string,
): ReadonlyArray<{ readonly provider?: unknown; readonly driver?: unknown; readonly nativeId?: unknown }> | undefined => {
  if (!existsSync(file)) return undefined
  let database: Database | undefined
  try {
    database = new Database(file, { readonly: true })
    return database.query(
      "SELECT provider, driver, json_extract(payload_json, '$.nativeThreadRef.nativeId') AS nativeId " +
      'FROM orchestration_v2_projection_provider_threads WHERE thread_id = ?',
    ).all(threadId) as ReadonlyArray<{ readonly provider?: unknown; readonly driver?: unknown; readonly nativeId?: unknown }>
  } catch {
    return undefined
  } finally {
    try {
      database?.close()
    } catch {}
  }
}

const nativeStore = (provider: unknown, driver: unknown): 'claude' | 'codex' | undefined => {
  const words = [provider, driver].filter((value): value is string => typeof value === 'string')
    .join(' ').toLowerCase()
  const claude = words.includes('claude')
  const codex = words.includes('codex')
  return claude === codex ? undefined : claude ? 'claude' : 'codex'
}

export const claudeConfigDirOf = (home: string, env: Readonly<Record<string, string | undefined>>): string =>
  env.CLAUDE_CONFIG_DIR ?? join(home, '.claude')
export const codexHomeOf = (home: string, env: Readonly<Record<string, string | undefined>>): string =>
  env.CODEX_HOME ?? join(home, '.codex')
export const t3HomeOf = (home: string, env: Readonly<Record<string, string | undefined>>): string =>
  env.T3CODE_HOME ?? join(home, '.t3')
export const t3StateFileOf = (home: string, env: Readonly<Record<string, string | undefined>>): string =>
  join(t3HomeOf(home, env), 'userdata', 'statev2.sqlite')

// What the T3 Code state knows about one thread: its provider instance (for T3's own
// provider cache), and its native id and local store when every row agrees. A missing
// thread or an ambiguous set of rows returns undefined.
export const threadInfoOf = (stateFile: string, threadId: string): Readonly<{
  readonly provider: Of<typeof Name> | undefined
  readonly driver: Of<typeof Name> | undefined
  readonly nativeId: Of<typeof Name> | undefined
  readonly store: 'claude' | 'codex' | undefined
}> | undefined => {
  const rows = threadRows(stateFile, threadId)
  if (rows === undefined || rows.length === 0) return undefined
  const uniqueWords = (values: readonly unknown[]): readonly Of<typeof Name>[] => [...new Set(values.flatMap((value) =>
    typeof value === 'string' && value.trim() !== '' && !value.includes('\0') ? [Name.make(value)] : []))]
  const providers = uniqueWords(rows.map((row) => row.provider))
  const drivers = uniqueWords(rows.map((row) => row.driver))
  const named = rows.flatMap((row) => typeof row.nativeId === 'string' &&
    row.nativeId.trim() !== '' && !row.nativeId.includes('\0')
    ? [{ nativeId: Name.make(row.nativeId), store: nativeStore(row.provider, row.driver) }] : [])
  const ids = new Set(named.map((row) => row.nativeId))
  const stores = [...new Set(named.map((row) => row.store))]
  const store = ids.size === 1 && stores.length === 1 && (stores[0] === 'claude' || stores[0] === 'codex')
    ? stores[0] : undefined
  return {
    provider: providers.length === 1 ? providers[0] : undefined,
    driver: drivers.length === 1 ? drivers[0] : undefined,
    nativeId: store === undefined ? undefined : [...ids][0],
    store,
  }
}

const threadUsage = (
  home: string, directory: string, threadId: string, env: Readonly<Record<string, string | undefined>>,
  since: number | undefined, until: number | undefined,
): Usage => {
  const native = threadInfoOf(t3StateFileOf(home, env), threadId)
  if (native?.nativeId === undefined || native.store === undefined) return NotReported
  if (native.store === 'claude')
    return claudeUsage(claudeConfigDirOf(home, env), directory, native.nativeId)
  return codexUsage(codexHomeOf(home, env), directory, native.nativeId, since, until)
}

// Which local store belongs to the staff's launch template. The template names the CLI; an
// unknown CLI is NotReported: a wrapper launch stays NotReported wherever it is observed.
export const storeOf = (launch: string): 'claude' | 'codex' | 'opencode' | undefined => {
  for (const word of launch.split(/\s+/u)) {
    const name = word.replace(/^['"]+|['"]+$/gu, '').split(/[/\\]/u).at(-1)?.toLowerCase()
    if (name === 'claude' || name === 'claude.exe') return 'claude'
    if (name === 'codex' || name === 'codex.exe') return 'codex'
    if (name === 'opencode' || name === 'opencode.exe') return 'opencode'
  }
  return undefined
}

// The reader is best effort: every failure is NotReported. The options are test seams for a
// temporary home, environment, session start and observation/end instant.
export const readSessionUsage = (
  session: Exclude<StaffSession, { _tag: 'Ended' }>, staff: Pick<Staff, 'launch'>, directory: string,
  options: {
    readonly home?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly since?: number
    readonly until?: number
  } = {},
): Usage => {
  try {
    const env = options.env ?? process.env
    const home = options.home ?? env.HOME ?? homedir()
    const key = session.key
    const uuid = providerSessionLaunchUuid(key)
    if (session._tag !== 'Starting' && session.address._tag === 'Thread')
      return threadUsage(home, directory, session.address.thread, env, options.since, options.until)
    const store = storeOf(staff.launch)
    // A pane's CLI inherits HOME, so its transcript lives under ~/.claude, as before. Only a
    // T3 Code thread may need the server's CLAUDE_CONFIG_DIR: T3 starts its Claude provider
    // there, and its native transcript follows that config directory.
    if (store === 'claude') return claudeUsage(join(home, '.claude'), directory, uuid)
    if (store === 'codex') {
      return codexUsage(codexHomeOf(home, env), directory, uuid, options.since, options.until)
    }
    if (store === 'opencode') return opencodeUsage(opencodePath(home, env), key, uuid)
    return NotReported
  } catch {
    return NotReported
  }
}
