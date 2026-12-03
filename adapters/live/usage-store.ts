// The CLI's own local session store, read for a session's measured usage at Paused/Ended.
// This module only reads: it never writes a provider store, and it never adds a journal record.
// An absent, unreadable or unmatched store is NotReported; the checked session action carries
// the answer and the one usage derivation reads the observation.
import { Database } from 'bun:sqlite'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  TokenCount,
  type StaffSession, type Usage,
} from '../../core/schema/project.ts'
import { providerSessionUuid } from '../../core/services/project.ts'

const NotReported: Usage = { _tag: 'NotReported' }
const reported = (tokens: number): Usage =>
  Number.isFinite(tokens) && tokens >= 0
    ? { _tag: 'Reported', tokens: TokenCount.make(Math.trunc(tokens)) }
    : NotReported

const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const count = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

// Claude Code encodes a project's working directory as its folder name by replacing every
// character outside [A-Za-z0-9] with a dash.
export const claudeProjectFolder = (directory: string): string =>
  resolve(directory).replace(/[^A-Za-z0-9]/gu, '-')

// A JSONL line that does not parse is not a usage field: skip it and keep reading the rest.
const jsonLines = (file: string): readonly unknown[] => {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const entries: unknown[] = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  return entries
}

const jsonlFiles = (directory: string): readonly string[] => {
  try {
    return readdirSync(directory).filter((name) => name.endsWith('.jsonl'))
  } catch {
    return []
  }
}

// Claude Code stores each session as `<provider-uuid>.jsonl` under
// `~/.claude/projects/<encoded-cwd>/`. The launched `--session-id` is the provider UUID, so
// the file name or a line's `sessionId` identifies the session. Each assistant message's
// `message.usage` is summed over the four billed fields; `total_tokens` is used when the
// provider reports it instead. Cache creation and cache read are billed, so both count.
const claudeUsage = (home: string, directory: string, uuid: string): Usage => {
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  let total = 0
  let found = false
  for (const name of jsonlFiles(folder)) {
    const file = join(folder, name)
    let matches = name.slice(0, -'.jsonl'.length) === uuid
    let fileTotal = 0
    let fileFound = false
    for (const entry of jsonLines(file)) {
      if (!record(entry)) continue
      if (entry.sessionId === uuid) matches = true
      if (!record(entry.message) || !record(entry.message.usage)) continue
      const usage = entry.message.usage
      const sum = count(usage.input_tokens) + count(usage.output_tokens) +
        count(usage.cache_creation_input_tokens) + count(usage.cache_read_input_tokens)
      fileTotal += typeof usage.total_tokens === 'number' ? count(usage.total_tokens) : sum
      fileFound = true
    }
    if (!matches || !fileFound) continue
    total += fileTotal
    found = true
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

const rolloutOf = (file: string) => {
  const entries = jsonLines(file)
  let start: number | undefined
  let id: string | undefined
  let cwd: string | undefined
  let tokens: number | undefined
  for (const entry of entries) {
    if (!record(entry)) continue
    if (start === undefined && typeof entry.timestamp === 'string') {
      const at = Date.parse(entry.timestamp)
      if (Number.isFinite(at)) start = at
    }
    const payload = record(entry.payload) ? entry.payload : undefined
    if (!payload) continue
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
    if (payload.type === 'token_count' && totals && typeof totals.total_tokens === 'number')
      tokens = count(totals.total_tokens)
  }
  if (start === undefined) {
    try {
      start = statSync(file).mtimeMs
    } catch {
      start = 0
    }
  }
  return { start, id, cwd, tokens }
}

// Codex stores rollouts under `$CODEX_HOME/sessions/**/rollout-*.jsonl` (default ~/.codex).
// `session_meta.payload.id` identifies a launched session when the template supplies one.
// Codex's documented launch template has no session-id flag, so a rollout whose working
// directory is this project and whose start falls at or after the session's first journal
// event is the fallback. The last token_count in that rollout carries the running total.
const codexUsage = (codexHome: string, directory: string, uuid: string, since: number | undefined): Usage => {
  const wanted = [uuid, 'session:' + uuid]
  const windowStart = since === undefined ? undefined : since - 5_000
  let best: ReturnType<typeof rolloutOf> | undefined
  for (const file of rolloutFiles(join(codexHome, 'sessions'))) {
    const rollout = rolloutOf(file)
    const byId = rollout.id !== undefined && wanted.includes(rollout.id)
    const byDirectory = rollout.cwd !== undefined && windowStart !== undefined &&
      resolve(rollout.cwd) === resolve(directory) && Number.isFinite(rollout.start) && rollout.start >= windowStart
    if (!byId && !byDirectory) continue
    if (!best || rollout.start > best.start) best = rollout
  }
  return best && best.tokens !== undefined ? reported(best.tokens) : NotReported
}

const opencodePath = (home: string, env: Readonly<Record<string, string | undefined>>): string => {
  const data = env.XDG_DATA_HOME
  return data ? join(data, 'opencode', 'opencode.db') : join(home, '.local', 'share', 'opencode', 'opencode.db')
}

// opencode keeps `session_message` in its own SQLite database. Each assistant message's
// `data.tokens` has input, output, reasoning and cache read/write; all five are summed.
// The launched session is the journal key, its 32-hex suffix or its provider UUID.
const opencodeUsage = (file: string, key: string, uuid: string): Usage => {
  if (!existsSync(file)) return NotReported
  const suffix = key.startsWith('session:') ? key.slice('session:'.length) : key
  let database: Database | undefined
  try {
    database = new Database(file, { readonly: true })
    const rows = database.query(
      "SELECT data FROM session_message WHERE type = 'assistant' AND session_id IN (?, ?, ?)",
    ).all(key, suffix, uuid) as ReadonlyArray<{ readonly data?: unknown }>
    let total = 0
    let found = false
    for (const row of rows) {
      let data: unknown = row.data
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data)
        } catch {
          continue
        }
      }
      if (!record(data) || !record(data.tokens)) continue
      const { tokens } = data
      const cache = record(tokens.cache) ? tokens.cache : undefined
      total += count(tokens.input) + count(tokens.output) + count(tokens.reasoning) +
        count(cache?.read) + count(cache?.write)
      found = true
    }
    return found ? reported(total) : NotReported
  } catch {
    return NotReported
  } finally {
    try {
      database?.close()
    } catch {}
  }
}

// Which local store belongs to the staff's launch template. The template names the CLI;
// the subscription's provider wording is the fallback for a wrapper or a renamed binary.
const storeOf = (launch: string, provider: string | undefined): 'claude' | 'codex' | 'opencode' | undefined => {
  for (const word of launch.split(/\s+/u)) {
    const name = word.replace(/^['"]+|['"]+$/gu, '').split(/[/\\]/u).at(-1)?.toLowerCase()
    if (name === 'claude' || name === 'claude.exe') return 'claude'
    if (name === 'codex' || name === 'codex.exe') return 'codex'
    if (name === 'opencode' || name === 'opencode.exe') return 'opencode'
  }
  const words = provider?.toLowerCase() ?? ''
  if (/\bclaude\b/u.test(words)) return 'claude'
  if (/\bcodex\b/u.test(words)) return 'codex'
  if (/\bopencode\b/u.test(words)) return 'opencode'
  return undefined
}

// The reader is best effort: every failure is NotReported, and the stores are opened read-only.
// The options are test seams for a temporary home, environment and session start instant.
export const readSessionUsage = (
  session: Exclude<StaffSession, { _tag: 'Ended' }>, directory: string,
  options: {
    readonly home?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly since?: number
    readonly provider?: string
  } = {},
): Usage => {
  try {
    const env = options.env ?? process.env
    const home = options.home ?? env.HOME ?? homedir()
    const key = session.key
    const uuid = providerSessionUuid(key)
    const store = storeOf(session.staff.launch, options.provider)
    if (store === 'claude') return claudeUsage(home, directory, uuid)
    if (store === 'codex') return codexUsage(env.CODEX_HOME ?? join(home, '.codex'), directory, uuid, options.since)
    if (store === 'opencode') return opencodeUsage(opencodePath(home, env), key, uuid)
    return NotReported
  } catch {
    return NotReported
  }
}

