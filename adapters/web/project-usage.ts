// The server's live usage read for the staff sidebar (X2/X3): one quota per current staff key,
// read from the provider at request time and cached briefly in memory. Nothing is journaled or
// written, and a reader failure is Unavailable rather than an error response.
import { DateTime, Schema } from 'effect'
import { Quota, type Provider } from '../../core/derived/project/quota.ts'
import {
  latestSession, projectStaff, subscriptionOf,
  type Of, type Project, type Timestamp,
} from '../../core/schema/project.ts'
import { providerOfStaff, readProviderQuota, type QuotaContext } from '../live/provider-quota.ts'

const unavailable: Quota = { _tag: 'Unavailable' }

export const USAGE_CACHE_TTL_MS = 60_000
export const UNAVAILABLE_CACHE_TTL_MS = 15_000

export type UsageReader = (provider: Provider, context: QuotaContext) => Promise<Quota>

export type UsageCacheOptions = Readonly<{
  readonly now?: () => Of<typeof Timestamp>
  readonly ttlMs?: number
  readonly unavailableTtlMs?: number
}>

export type UsageCache = Readonly<{
  readonly read: (key: string, load: (now: Of<typeof Timestamp>) => Promise<Quota>) => Promise<Quota>
  readonly clear: () => void
}>

type CacheEntry = Readonly<{
  readonly quota: Quota
  readonly expiresAt: number
}>

const earliestReset = (quota: Quota): number | undefined => {
  if (quota._tag !== 'Reported') return undefined
  let earliest: number | undefined
  for (const window of quota.windows) {
    const millis = DateTime.toEpochMillis(window.resetsAt)
    if (!Number.isFinite(millis)) continue
    if (earliest === undefined || millis < earliest) earliest = millis
  }
  return earliest
}

export const createUsageCache = (options: UsageCacheOptions = {}): UsageCache => {
  const now = options.now ?? (() => DateTime.makeUnsafe(Date.now()))
  const ttlMs = options.ttlMs ?? USAGE_CACHE_TTL_MS
  const unavailableTtlMs = options.unavailableTtlMs ?? UNAVAILABLE_CACHE_TTL_MS
  const entries = new Map<string, CacheEntry>()
  const pending = new Map<string, Promise<Quota>>()
  let generation = 0

  const fresh = (entry: CacheEntry, nowMs: number): boolean => {
    if (nowMs >= entry.expiresAt) return false
    const reset = entry.quota._tag === 'Reported' ? earliestReset(entry.quota) : undefined
    return reset === undefined || nowMs < reset
  }

  const read = (key: string, load: (now: Of<typeof Timestamp>) => Promise<Quota>): Promise<Quota> => {
    const at = now()
    const atMs = DateTime.toEpochMillis(at)
    const existing = entries.get(key)
    if (existing !== undefined && fresh(existing, atMs)) return Promise.resolve(existing.quota)
    if (existing !== undefined) entries.delete(key)
    const running = pending.get(key)
    if (running !== undefined) return running
    const ownGeneration = generation
    const promise = (async (): Promise<Quota> => {
      let quota: Quota
      try {
        const loaded = await load(at)
        quota = loaded._tag === 'Reported' || loaded._tag === 'Unavailable' ? loaded : unavailable
      } catch {
        quota = unavailable
      }
      if (generation === ownGeneration)
        entries.set(key, {
          quota,
          expiresAt: atMs + (quota._tag === 'Unavailable' ? unavailableTtlMs : ttlMs),
        })
      return quota
    })()
    let tracked: Promise<Quota>
    tracked = promise.finally(() => {
      if (pending.get(key) === tracked) pending.delete(key)
    })
    pending.set(key, tracked)
    return tracked
  }

  const clear = (): void => {
    entries.clear()
    pending.clear()
    generation += 1
  }

  return { read, clear }
}

type UsageContext = Readonly<{
  readonly directory?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly name?: string
}>

const cacheKey = (
  context: UsageContext,
  subject: string,
  provider: Provider,
): string => JSON.stringify([context.directory ?? '', context.name ?? '', subject, provider])

// Claude reads one account-wide quota behind its login; staff on the same subscription account
// share that reading. Codex rollouts and T3 threads are per session, so their keys stay per session.
const quotaSubject = (
  project: Project, member: Parameters<typeof subscriptionOf>[1], session: ReturnType<typeof latestSession>,
  provider: Provider,
): string => {
  if (provider === 'Claude') {
    const subscription = subscriptionOf(project, member)
    return subscription === undefined ? `staff:${String(member.key)}` : `account:${String(subscription.account)}`
  }
  return session === undefined ? `staff:${String(member.key)}` : `session:${String(session.key)}`
}

export const usageReport = async (
  project: Project,
  context: UsageContext,
  cache: UsageCache,
  reader: UsageReader = readProviderQuota,
): Promise<{ readonly usage: Readonly<Record<string, Quota>> }> => {
  const entries = await Promise.all(projectStaff(project).map(async (member): Promise<readonly [string, Quota]> => {
    try {
      const session = latestSession(project, member)
      const provider = providerOfStaff(member, session)
      if (provider === undefined) return [String(member.key), unavailable] as const
      const quota = await cache.read(cacheKey(context, quotaSubject(project, member, session, provider), provider), (now) => reader(provider, {
        directory: context.directory,
        env: context.env,
        now,
        session,
      }))
      return [String(member.key), quota] as const
    } catch {
      return [String(member.key), unavailable] as const
    }
  }))
  return { usage: Object.fromEntries(entries) }
}

export const encodeUsage = (
  report: { readonly usage: Readonly<Record<string, Quota>> },
): { readonly usage: Readonly<Record<string, unknown>> } => ({
  usage: Object.fromEntries(Object.entries(report.usage).map(([key, quota]) => [
    key, Schema.encodeSync(Quota)(quota),
  ])),
})
