// The CLI's own local session store, read for a session's measured usage at Paused/Ended.
// This module only reads: it never writes a provider store, and it never adds a journal record.
// An absent, unreadable or unmatched store is NotReported; the checked session action carries
// the answer and the one usage derivation reads the observation.
import { Database } from 'bun:sqlite'
import {
  copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  TokenCount,
  type StaffSession, type Usage,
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
// `~/.claude/projects/<encoded-cwd>/`. The named file is the session's own file; only its
// lines whose `sessionId` is this launch are summed, so a foreign line in it is ignored.
// Other files are only a fallback while no named file exists, and even then only matching
// `sessionId` lines count. That keeps the file-name and line matches from double counting.
const claudeUsage = (home: string, directory: string, uuid: string): Usage => {
  const folder = join(home, '.claude', 'projects', claudeProjectFolder(directory))
  const names = jsonlFiles(folder)
  const canonical = names.filter((name) => name === uuid + '.jsonl')
  const candidates = canonical.length ? canonical : names
  let total = 0
  let found = false
  for (const name of candidates) {
    let fileTotal = 0
    let fileFound = false
    for (const entry of jsonLines(join(folder, name))) {
      if (!record(entry) || entry.sessionId !== uuid) continue
      if (!record(entry.message) || !record(entry.message.usage)) continue
      const amount = claudeAmount(entry.message.usage)
      if (amount === undefined) continue
      fileTotal += amount
      fileFound = true
    }
    if (!fileFound) continue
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
    if (payload.type === 'token_count' && totals && numeric(totals.total_tokens))
      tokens = totals.total_tokens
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
// `session_meta.payload.id` is the launched id: any exact id wins over the cwd fallback and
// is never displaced by a later rollout. The fallback is for the documented template that
// carries no id: one rollout whose cwd is this project and whose start lies in the session
// window [start, end]. Two cwd candidates are ambiguous and read NotReported rather than
// guessing a later or concurrent session. The last token_count carries the running total.
const codexUsage = (
  codexHome: string, directory: string, uuid: string, since: number | undefined, until: number | undefined,
): Usage => {
  const wanted = [uuid, 'session:' + uuid]
  const rollouts = rolloutFiles(join(codexHome, 'sessions')).map(rolloutOf)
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

// opencode keeps `session_message` in a WAL SQLite database. Opening the live file would
// touch its `-shm`; a private copy of the DB and its WAL/SHM is opened instead, so the
// provider's bytes never change. Only the assistant `data.tokens` object is selected.
// The launched session is the journal key, its 32-hex suffix or the launch UUID.
const opencodeUsage = (file: string, key: string, uuid: string): Usage => {
  if (!existsSync(file)) return NotReported
  const suffix = key.startsWith('session:') ? key.slice('session:'.length) : key
  const directory = mkdtempSync(join(tmpdir(), 'aristoteles-usage-'))
  const copy = join(directory, 'opencode.db')
  let database: Database | undefined
  try {
    copyFileSync(file, copy)
    for (const part of ['-wal', '-shm']) {
      if (existsSync(file + part)) copyFileSync(file + part, copy + part)
    }
    database = new Database(copy)
    const rows = database.query(
      "SELECT json_extract(data, '$.tokens') AS tokens FROM session_message " +
      "WHERE type = 'assistant' AND session_id IN (?, ?, ?)",
    ).all(key, suffix, uuid) as ReadonlyArray<{ readonly tokens?: unknown }>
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
  } catch {
    return NotReported
  } finally {
    try {
      database?.close()
    } catch {}
    try {
      rmSync(directory, { recursive: true, force: true })
    } catch {}
  }
}

// Which local store belongs to the staff's launch template. The template names the CLI; an
// unknown CLI is NotReported. The provider wording is carried on every call path for parity
// but never enables a store: a wrapper launch stays NotReported wherever it is observed.
const storeOf = (launch: string): 'claude' | 'codex' | 'opencode' | undefined => {
  for (const word of launch.split(/\s+/u)) {
    const name = word.replace(/^['"]+|['"]+$/gu, '').split(/[/\\]/u).at(-1)?.toLowerCase()
    if (name === 'claude' || name === 'claude.exe') return 'claude'
    if (name === 'codex' || name === 'codex.exe') return 'codex'
    if (name === 'opencode' || name === 'opencode.exe') return 'opencode'
  }
  return undefined
}

// The reader is best effort: every failure is NotReported. The options are test seams for a
// temporary home, environment, session start and observation/end instant. `provider` is
// accepted so every call path carries the same context; it is not a store selector.
export const readSessionUsage = (
  session: Exclude<StaffSession, { _tag: 'Ended' }>, directory: string,
  options: {
    readonly home?: string
    readonly env?: Readonly<Record<string, string | undefined>>
    readonly since?: number
    readonly until?: number
    readonly provider?: string
  } = {},
): Usage => {
  try {
    const env = options.env ?? process.env
    const home = options.home ?? env.HOME ?? homedir()
    const key = session.key
    const uuid = providerSessionLaunchUuid(key)
    const store = storeOf(session.staff.launch)
    if (store === 'claude') return claudeUsage(home, directory, uuid)
    if (store === 'codex') {
      return codexUsage(env.CODEX_HOME ?? join(home, '.codex'), directory, uuid, options.since, options.until)
    }
    if (store === 'opencode') return opencodeUsage(opencodePath(home, env), key, uuid)
    return NotReported
  } catch {
    return NotReported
  }
}
