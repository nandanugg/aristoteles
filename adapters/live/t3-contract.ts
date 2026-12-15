// What Aristoteles relies on from the local T3 Code CLI (v0.1.14). One module holds the
// commands, their flags, the JSON fields we read, the thread status set, the usage-limit
// wording and the runtime-version resolution. A test runs every path against a stub `t3`.
//
// Verified against T3 Code v0.1.14:
//   t3 thread list [--project <dir>] --json           -> thread summaries (newest first)
//   t3 thread start <project> <message> --json        -> { threadId, projectId, runId }
//   t3 thread send <thread> <message> --json          -> { threadId, runId, delivery, ... }
//   t3 thread show <thread> --json                    -> { thread, messages: [{ role, text }], error }
// There is no env flag on start: the provider inherits the T3 Code server's environment.
// There is no read, wait or interrupt subcommand. `t3` is not on PATH on the VPS; the
// service's runtime state names the active version under ~/.t3/runtime/versions.
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Address, Markdown, Name, ReadPosition, Rationale, type Of } from '../../core/schema/project.ts'

// The status values `thread.status` can carry: the idle marker plus every run status.
export const T3_THREAD_STATUSES = [
  'idle',
  'preparing',
  'queued',
  'starting',
  'running',
  'waiting',
  'completed',
  'interrupted',
  'failed',
  'cancelled',
  'rolled_back',
] as const
const statuses = new Set<string>(T3_THREAD_STATUSES)
// Idle threads can be awakened by a message, so a settled idle thread is not ended.
const idleStatuses = new Set<(typeof T3_THREAD_STATUSES)[number]>(['idle', 'completed'])

// Thread ids are trimmed, non-empty strings (T3 Code's ThreadId schema); the CLI accepts
// them as given. The check is deliberately the source's shape, not a guess at a UUID.
export const t3ThreadId = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' && value === value.trim() ? value : undefined

export const t3Home = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  env.T3CODE_HOME ?? join(env.HOME ?? homedir(), '.t3')

const executable = (path: string): boolean => {
  try {
    accessSync(path, constants.X_OK)
    return statSync(path).isFile()
  } catch {
    return false
  }
}
const versionOrder = (left: string, right: string): number => {
  const parts = (value: string) => value.split(/[.+-]/u).map((part) => {
    const number = Number(part)
    return Number.isSafeInteger(number) ? number : -1
  })
  const a = parts(left)
  const b = parts(right)
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? -1) - (b[index] ?? -1)
    if (difference !== 0) return difference
  }
  return left.localeCompare(right)
}
const versionBinary = (home: string, version: string): string | undefined => {
  const path = join(home, 'runtime', 'versions', version, 't3')
  return executable(path) ? path : undefined
}

// The service state names the active runtime version. A missing or unreadable state falls
// back to the newest installed version, then to PATH.
export const resolveT3 = (env: Readonly<Record<string, string | undefined>> = process.env): string | undefined => {
  const home = t3Home(env)
  try {
    const state: unknown = JSON.parse(readFileSync(join(home, 'runtime', 'service-state.json'), 'utf8'))
    const activeVersion = typeof state === 'object' && state !== null && 'activeVersion' in state
      ? (state as { readonly activeVersion?: unknown }).activeVersion : undefined
    if (typeof activeVersion === 'string') {
      const found = versionBinary(home, activeVersion)
      if (found !== undefined) return found
    }
  } catch {
    // No service state, or a state from another protocol: the versions folder decides.
  }
  try {
    const versions = readdirSync(join(home, 'runtime', 'versions'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(versionOrder)
    for (const version of versions.reverse()) {
      const found = versionBinary(home, version)
      if (found !== undefined) return found
    }
  } catch {
    // No versions folder.
  }
  return Bun.which('t3', { PATH: env.PATH ?? process.env.PATH ?? '' }) ?? undefined
}

const record = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const call = (
  binary: string, cwd: string, args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly stdout: string; readonly stderr: string; readonly ok: boolean } => {
  const result = Bun.spawnSync([binary, ...args], { cwd, env })
  return {
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
    ok: result.exitCode === 0,
  }
}
const failure = (what: string, stderr: string) =>
  new Error(`${what} failed${stderr.trim() === '' ? '.' : ': ' + stderr.trim()}`)
const parse = (what: string, text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${what} did not print JSON.`)
  }
}
const word = (value: unknown): Of<typeof Name> | undefined =>
  typeof value === 'string' && value !== '' && value === value.trim() ? Name.make(value) : undefined
const url = (value: unknown): URL | null => {
  if (typeof value !== 'string') return null
  try {
    return new URL(value)
  } catch {
    return null
  }
}
const date = (value: unknown): Date | null => {
  if (typeof value !== 'string') return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
const text = (value: unknown): Of<typeof Rationale> | null =>
  typeof value === 'string' && value.trim() !== '' ? Rationale.make(value) : null
const thread = (value: unknown) => {
  if (!record(value) || !record(value.thread)) return null
  const found = value.thread
  const threadId = t3ThreadId(found.threadId)
  const status = typeof found.status === 'string' && statuses.has(found.status)
    ? found.status as (typeof T3_THREAD_STATUSES)[number] : undefined
  const activeRunId = found.activeRunId === null ? null : word(found.activeRunId)
  const pending = typeof found.pendingRequestCount === 'number' && Number.isSafeInteger(found.pendingRequestCount) &&
    found.pendingRequestCount >= 0 ? ReadPosition.make(found.pendingRequestCount) : undefined
  const settledAt = date(found.settledAt)
  if (threadId === undefined || status === undefined || activeRunId === undefined || pending === undefined)
    return null
  // T3 Code's raw thread JSON names the display title `title`; the parsed contract exposes
  // the ruled `name` field.
  return { threadId: Address.Thread.make(threadId), status, activeRunId, pendingRequestCount: pending,
    settledAt, name: word(found.title) ?? null, link: url(found.link) }
}

export const t3ThreadStart = (
  binary: string, cwd: string, message: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly threadId: Of<typeof Address.Thread>; readonly projectId: Of<typeof Name>; readonly runId: Of<typeof Name> | null } => {
  const result = call(binary, cwd, ['thread', 'start', cwd, message, '--json'], env)
  if (!result.ok) throw failure('The T3 Code thread start', result.stderr)
  const value = parse('The T3 Code thread start', result.stdout)
  if (!record(value)) throw new Error('The T3 Code thread start printed an unexpected shape.')
  const threadId = t3ThreadId(value.threadId)
  const projectId = word(value.projectId)
  const runId = value.runId === null ? null : word(value.runId)
  if (threadId === undefined || projectId === undefined || runId === undefined)
    throw new Error('The T3 Code thread start did not name a thread, project and run.')
  return { threadId: Address.Thread.make(threadId), projectId, runId }
}

export const t3ThreadShow = (
  binary: string, cwd: string, threadId: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  readonly thread: {
    readonly threadId: Of<typeof Address.Thread>
    readonly status: (typeof T3_THREAD_STATUSES)[number]
    readonly activeRunId: Of<typeof Name> | null
    readonly pendingRequestCount: Of<typeof ReadPosition>
    readonly settledAt: Date | null
    readonly name: Of<typeof Name> | null
    readonly link: URL | null
  }
  readonly error: Of<typeof Rationale> | null
  readonly messages: readonly {
    readonly role: 'user' | 'assistant' | 'system'
    readonly text: Of<typeof Markdown>
  }[]
} | null => {
  const result = call(binary, cwd, ['thread', 'show', threadId, '--json'], env)
  if (!result.ok) return null
  let value: unknown
  try {
    value = parse('The T3 Code thread show', result.stdout)
  } catch {
    return null
  }
  const found = thread(value)
  if (found === null || !record(value)) return null
  const messages = Array.isArray(value.messages)
    ? value.messages.flatMap((message) => {
      if (!record(message) || typeof message.text !== 'string') return []
      const role: 'user' | 'assistant' | 'system' | undefined =
        message.role === 'user' || message.role === 'assistant' || message.role === 'system'
          ? message.role : undefined
      return role === undefined ? [] : [{ role, text: Markdown.make(message.text) }]
    })
    : []
  return { thread: found, error: value.error === null ? null : text(value.error), messages }
}

export const t3ThreadSend = (
  binary: string, cwd: string, threadId: string, message: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): { readonly threadId: Of<typeof Address.Thread>; readonly runId: Of<typeof Name>; readonly delivery: 'started' | 'queued' | 'steered' | 'restarted' } => {
  const result = call(binary, cwd, ['thread', 'send', threadId, message, '--json'], env)
  if (!result.ok) throw failure('The T3 Code thread send', result.stderr)
  const value = parse('The T3 Code thread send', result.stdout)
  if (!record(value)) throw new Error('The T3 Code thread send printed an unexpected shape.')
  const id = t3ThreadId(value.threadId)
  const runId = word(value.runId)
  const delivery = value.delivery
  if (id === undefined || runId === undefined ||
      (delivery !== 'started' && delivery !== 'queued' && delivery !== 'steered' && delivery !== 'restarted'))
    throw new Error('The T3 Code thread send did not name the thread, run and delivery.')
  return { threadId: Address.Thread.make(id), runId, delivery }
}

export const t3ThreadList = (
  binary: string, cwd: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReadonlyArray<{
  readonly threadId: Of<typeof Address.Thread>
  readonly status: (typeof T3_THREAD_STATUSES)[number]
  readonly settledAt: Date | null
}> => {
  const result = call(binary, cwd, ['thread', 'list', '--project', cwd, '--json'], env)
  if (!result.ok) throw failure('The T3 Code thread list', result.stderr)
  const value = parse('The T3 Code thread list', result.stdout)
  if (!Array.isArray(value)) throw new Error('The T3 Code thread list printed an unexpected shape.')
  return value.flatMap((item) => {
    if (!record(item)) return []
    const threadId = t3ThreadId(item.threadId)
    const status = typeof item.status === 'string' && statuses.has(item.status)
      ? item.status as (typeof T3_THREAD_STATUSES)[number] : undefined
    return threadId === undefined || status === undefined
      ? [] : [{ threadId: Address.Thread.make(threadId), status, settledAt: date(item.settledAt) }]
  })
}

// The end path's exact settled test, and the stop-request distinction. A settled thread is
// idle and can still take another turn; it is ended only after a stop was requested.
export const t3Settled = (thread: {
  readonly activeRunId: Of<typeof Name> | null
  readonly pendingRequestCount: Of<typeof ReadPosition>
  readonly settledAt: Date | null
}): boolean => thread.activeRunId === null && Number(thread.pendingRequestCount) === 0 && thread.settledAt !== null
export const t3Ended = (thread: {
  readonly status: (typeof T3_THREAD_STATUSES)[number]
  readonly activeRunId: Of<typeof Name> | null
  readonly pendingRequestCount: Of<typeof ReadPosition>
  readonly settledAt: Date | null
}): boolean => t3Settled(thread) && !idleStatuses.has(thread.status)
export const t3UsageLimited = (
  error: Of<typeof Rationale> | null,
  status: (typeof T3_THREAD_STATUSES)[number],
  activeRunId: Of<typeof Name> | null,
): boolean => error !== null && activeRunId === null &&
  status !== 'running' && status !== 'starting' && status !== 'preparing' && status !== 'queued' &&
  status !== 'waiting' && status !== 'idle' && status !== 'completed' &&
  /\b(?:usage|rate)[ _-]?limit\b|\bquota\b|\b429\b|resource[ _]?exhausted|rate[_ ]limited/iu.test(error)

// A doctor line for the resolved binary. It reports the version and names every pinned
// command or flag the installed CLI does not answer; `ok` and `FAIL` are the doctor's prefix.
export const t3Doctor = (binary: string, cwd: string): string => {
  const version = call(binary, cwd, ['--version'])
  const report = /v?(\d+\.\d+\.\d+(?:[-+][^\s]*)?)/u.exec(version.stdout + '\n' + version.stderr)?.[1]
  if (!version.ok || report === undefined)
    return `FAIL ${binary} did not print a version`
  const listing = call(binary, cwd, ['thread', '--help'])
  const start = call(binary, cwd, ['thread', 'start', '--help'])
  const help = listing.stdout + '\n' + listing.stderr
  const startHelp = start.stdout + '\n' + start.stderr
  const missing = [
    ...['list', 'start', 'send', 'show'].filter((name) => !new RegExp(`\\b${name}\\b`, 'u').test(help)),
    ...(/--json\b/u.test(startHelp) ? [] : ['start --json']),
  ]
  return missing.length === 0
    ? `ok ${binary} v${report} (thread list|start|send|show --json)`
    : `FAIL ${binary} v${report} (missing ${missing.join(', ')})`
}
