// Provider quota readers (X2/X3). Each reader is best effort and read-only: it returns
// Unavailable for a missing, malformed, expired or unauthorized source and never throws into
// a request. The Claude reader may send one read-only GET to the provider's usage endpoint
// with the OAuth token already on the machine; the token is never logged, returned or stored.
// The Codex and T3 readers read the local stores they already own. Nothing here writes a
// provider store or adds a journal record.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DateTime } from 'effect'
import type { Provider, Quota, QuotaWindow } from '../../core/derived/project/quota.ts'
import {
  Address, Timestamp, WindowMinutes, WindowShare, latestSession,
  type Of, type Project, type Staff, type StaffSession,
} from '../../core/schema/project.ts'
import { providerSessionLaunchUuid } from '../../core/services/project.ts'
import {
  claudeConfigDirOf, codexHomeOf, codexRateLimits, storeOf, t3HomeOf, t3StateFileOf, threadInfoOf,
} from './usage-store.ts'

const unavailable: Quota = { _tag: 'Unavailable' }

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const validMillis = (millis: number): number | undefined =>
  Number.isFinite(millis) && Number.isFinite(new Date(millis).getTime()) ? millis : undefined

const isoMillis = (value: unknown): number | undefined => {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? validMillis(parsed) : undefined
}

const epochSecondsMillis = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? validMillis(value * 1000) : undefined

// T3 cache evolutions have used ISO strings; accept epoch seconds/millis as well.
const timestampMillis = (value: unknown): number | undefined => {
  if (typeof value !== 'number') return isoMillis(value)
  if (!Number.isFinite(value) || value <= 0) return undefined
  return value > 1e12 ? validMillis(value) : validMillis(value * 1000)
}

const usedFraction = (percent: unknown): number | undefined =>
  typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
    ? percent / 100 : undefined

const windowMinutes = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined

const rawWindow = (usageWindow: number, used: number, resetsAtMs: number) => ({ usageWindow, used, resetsAtMs })

const reported = (now: Of<typeof Timestamp>, raw: readonly ReturnType<typeof rawWindow>[]): Quota => {
  if (raw.length === 0) return unavailable
  const sorted = [...raw].sort((left, right) =>
    left.usageWindow - right.usageWindow || left.resetsAtMs - right.resetsAtMs)
  const windows: QuotaWindow[] = sorted.map(({ usageWindow, used, resetsAtMs }) => ({
    usageWindow: WindowMinutes.make(usageWindow),
    used: WindowShare.make(used),
    resetsAt: DateTime.makeUnsafe(resetsAtMs),
  }))
  const [first, ...rest] = windows
  return first === undefined ? unavailable : { _tag: 'Reported', readAt: now, windows: [first, ...rest] }
}

const safe = async (read: () => Promise<Quota> | Quota): Promise<Quota> => {
  try {
    return await read()
  } catch {
    return unavailable
  }
}

const resolveContext = (context: Readonly<{
  readonly directory?: string
  readonly session?: StaffSession
  readonly thread?: Of<typeof Address.Thread>
  readonly home?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly now?: Of<typeof Timestamp>
  readonly fetch?: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly since?: number
  readonly until?: number
}>): Readonly<{
  readonly home: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly now: Of<typeof Timestamp>
  readonly directory: string | undefined
  readonly session: StaffSession | undefined
  readonly thread: Of<typeof Address.Thread> | undefined
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>
  readonly configDir: string
  readonly codexHome: string
  readonly t3Home: string
  readonly since: number | undefined
  readonly until: number | undefined
}> => {
  const env = context.env ?? process.env
  const home = context.home ?? env.HOME ?? homedir()
  const now = context.now ?? DateTime.makeUnsafe(Date.now())
  const session = context.session
  const thread = context.thread ?? (session?._tag === 'Live' || session?._tag === 'Paused'
    ? session.address._tag === 'Thread' ? session.address.thread : undefined : undefined)
  return {
    home, env, now, session, thread,
    directory: context.directory,
    fetch: context.fetch ?? fetch,
    configDir: claudeConfigDirOf(home, env),
    codexHome: codexHomeOf(home, env),
    t3Home: t3HomeOf(home, env),
    since: context.since,
    until: context.until,
  }
}

// The provider a staff member's quota comes from: a T3 Code thread reads T3's provider
// state, while a pane launch names the CLI in its launch template. A model name is only a
// fallback when the template names no known CLI at all.
export const providerOfStaff = (
  staff: Readonly<{ readonly launch: string; readonly model?: string }>,
  session?: StaffSession,
): Provider | undefined => {
  if ((session?._tag === 'Live' || session?._tag === 'Paused') &&
      session.address._tag === 'Thread') return 'T3'
  const store = storeOf(staff.launch)
  if (store === 'claude') return 'Claude'
  if (store === 'codex') return 'Codex'
  if (store !== undefined) return undefined
  const model = (staff.model ?? '').toLowerCase()
  if (model.includes('claude')) return 'Claude'
  if (model.includes('codex') || model.startsWith('gpt') || /^o\d/u.test(model)) return 'Codex'
  return undefined
}

const claudeCredential = (
  configDir: string, env: Readonly<Record<string, string | undefined>>, nowMs: number,
): Readonly<{ readonly token: string }> | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(configDir, '.credentials.json'), 'utf8'))
    if (isRecord(parsed) && isRecord(parsed.claudeAiOauth)) {
      const oauth = parsed.claudeAiOauth
      const token = typeof oauth.accessToken === 'string' && oauth.accessToken.trim() !== ''
        ? oauth.accessToken : undefined
      if (token !== undefined) {
        let expiresAt: number | undefined
        let valid = true
        if (oauth.expiresAt !== undefined && oauth.expiresAt !== null) {
          if (typeof oauth.expiresAt !== 'number' || !Number.isFinite(oauth.expiresAt)) valid = false
          else expiresAt = oauth.expiresAt
        }
        if (valid && (expiresAt === undefined || expiresAt > nowMs)) return { token }
      }
    }
  } catch {
    // An absent or unreadable credentials file may still have an environment token.
  }
  const envToken = env.CLAUDE_CODE_OAUTH_TOKEN
  return typeof envToken === 'string' && envToken.trim() !== '' ? { token: envToken } : undefined
}

const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const CLAUDE_USAGE_WINDOWS: readonly (readonly [string, number])[] = [
  ['five_hour', 300],
  ['seven_day', 10080],
]

const claudeQuotaFrom = (body: unknown, now: Of<typeof Timestamp>): Quota => {
  if (!isRecord(body)) return unavailable
  const raw: Array<ReturnType<typeof rawWindow>> = []
  for (const [key, minutes] of CLAUDE_USAGE_WINDOWS) {
    const entry = body[key]
    if (!isRecord(entry)) continue
    const used = usedFraction(entry.utilization)
    const resetsAtMs = timestampMillis(entry.resets_at)
    if (used === undefined || resetsAtMs === undefined) continue
    raw.push(rawWindow(minutes, used, resetsAtMs))
  }
  return reported(now, raw)
}

export const readClaudeQuota = (context: Parameters<typeof resolveContext>[0] = {}): Promise<Quota> => safe(async () => {
  const resolved = resolveContext(context)
  const credential = claudeCredential(resolved.configDir, resolved.env, DateTime.toEpochMillis(resolved.now))
  if (credential === undefined) return unavailable
  const response = await resolved.fetch(CLAUDE_USAGE_URL, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${credential.token}`,
      Accept: 'application/json',
      'anthropic-beta': 'oauth-2025-04-20',
    },
  })
  if (!response.ok) return unavailable
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return unavailable
  }
  return claudeQuotaFrom(body, resolved.now)
})

const codexQuotaFromRateLimits = (rateLimits: unknown, now: Of<typeof Timestamp>): Quota => {
  if (!isRecord(rateLimits)) return unavailable
  const raw: Array<ReturnType<typeof rawWindow>> = []
  for (const entry of [rateLimits.primary, rateLimits.secondary]) {
    if (!isRecord(entry)) continue
    const used = usedFraction(entry.used_percent)
    const minutes = windowMinutes(entry.window_minutes)
    const resetsAtMs = epochSecondsMillis(entry.resets_at)
    if (used === undefined || minutes === undefined || resetsAtMs === undefined) continue
    raw.push(rawWindow(minutes, used, resetsAtMs))
  }
  return reported(now, raw)
}

const codexQuota = (
  codexHome: string, now: Of<typeof Timestamp>,
  query: Readonly<{
    readonly session?: StaffSession
    readonly nativeId?: string
    readonly directory?: string
    readonly since?: number
    readonly until?: number
  }>,
): Quota => {
  const wanted = new Set<string>()
  if (query.session !== undefined) {
    const uuid = String(providerSessionLaunchUuid(query.session.key))
    wanted.add(uuid)
    wanted.add('session:' + uuid)
  }
  if (query.nativeId !== undefined) {
    wanted.add(query.nativeId)
    wanted.add('session:' + query.nativeId)
  }
  const rateLimits = codexRateLimits(codexHome, [...wanted], query.directory, query.since, query.until)
  return rateLimits === undefined ? unavailable : codexQuotaFromRateLimits(rateLimits, now)
}

export const readCodexQuota = (context: Parameters<typeof resolveContext>[0] = {}): Promise<Quota> => safe(async () => {
  const resolved = resolveContext(context)
  return codexQuota(resolved.codexHome, resolved.now, {
    session: resolved.session,
    directory: resolved.directory,
    since: resolved.since,
    until: resolved.until,
  })
})

const t3QuotaFromCache = (body: unknown, now: Of<typeof Timestamp>): Quota | undefined => {
  if (!isRecord(body) || !isRecord(body.usageLimits)) return undefined
  const entries = body.usageLimits.windows
  if (!Array.isArray(entries)) return undefined
  const raw: Array<ReturnType<typeof rawWindow>> = []
  for (const entry of entries) {
    if (!isRecord(entry)) continue
    const used = usedFraction(entry.usedPercent)
    const minutes = windowMinutes(entry.windowDurationMins)
    const resetsAtMs = timestampMillis(entry.resetsAt)
    if (used === undefined || minutes === undefined || resetsAtMs === undefined) continue
    raw.push(rawWindow(minutes, used, resetsAtMs))
  }
  return raw.length === 0 ? undefined : reported(now, raw)
}

const t3CachedQuota = (
  t3Home: string, info: NonNullable<ReturnType<typeof threadInfoOf>>, now: Of<typeof Timestamp>,
): Quota | undefined => {
  const names = new Set([info.provider, info.driver].flatMap((name) =>
    typeof name === 'string' && /^[A-Za-z0-9._-]+$/u.test(name) && !name.startsWith('.') ? [String(name)] : []))
  for (const name of names) {
    let body: unknown
    try {
      body = JSON.parse(readFileSync(join(t3Home, 'caches', name + '.json'), 'utf8'))
    } catch {
      continue
    }
    const quota = t3QuotaFromCache(body, now)
    if (quota !== undefined) return quota
  }
  return undefined
}

export const readT3Quota = (context: Parameters<typeof resolveContext>[0] = {}): Promise<Quota> => safe(async () => {
  const resolved = resolveContext(context)
  if (resolved.thread === undefined) return unavailable
  const info = threadInfoOf(t3StateFileOf(resolved.home, resolved.env), String(resolved.thread))
  if (info === undefined) return unavailable
  const cached = t3CachedQuota(resolved.t3Home, info, resolved.now)
  if (cached !== undefined) return cached
  if (info.nativeId !== undefined && info.store === 'claude') return await readClaudeQuota(context)
  if (info.nativeId !== undefined && info.store === 'codex')
    return codexQuota(resolved.codexHome, resolved.now, {
      nativeId: info.nativeId,
      directory: resolved.directory,
      since: resolved.since,
      until: resolved.until,
    })
  return unavailable
})

export const readProviderQuota = async (
  provider: Provider, context: Parameters<typeof resolveContext>[0] = {},
): Promise<Quota> => {
  try {
    switch (provider) {
      case 'Claude': return await readClaudeQuota(context)
      case 'Codex': return await readCodexQuota(context)
      case 'T3': return await readT3Quota(context)
    }
    return unavailable
  } catch {
    return unavailable
  }
}

export const readStaffQuota = (
  project: Project, staff: Staff, context: Parameters<typeof resolveContext>[0] = {},
): Promise<Quota> => safe(async () => {
  const session = context.session ?? latestSession(project, staff)
  const provider = providerOfStaff(staff, session)
  if (provider === undefined) return unavailable
  return await readProviderQuota(provider, { ...context, session })
})
