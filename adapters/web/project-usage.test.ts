import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect, Schema } from 'effect'
import { Quota, type Provider } from '../../core/derived/project/quota.ts'
import {
  LaunchText, ReadPosition, Staff, StaffKey, Timestamp, WindowMinutes, WindowShare, Words,
  latestSession, projectStaff, type Project,
} from '../../core/schema/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import {
  create, host, open, pipeline, staff, startFixtureSession, startTestServer, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { acceptStaffing } from '../../src/store/proposal.probe.ts'
import {
  createUsageCache, encodeUsage, UNAVAILABLE_CACHE_TTL_MS, USAGE_CACHE_TTL_MS, usageReport,
} from './project-usage.ts'

type UsageReader = NonNullable<Parameters<typeof usageReport>[3]>
type QuotaContext = Parameters<UsageReader>[1]

const stamp = (text: string) => Schema.decodeUnknownSync(Timestamp)(text)

const reported = (
  readAt: string,
  windows: readonly { readonly minutes: number; readonly used: number; readonly resetsAt: string }[],
): Quota => {
  const [first, ...rest] = windows.map(({ minutes, used, resetsAt }) => ({
    usageWindow: WindowMinutes.make(minutes),
    used: WindowShare.make(used),
    resetsAt: stamp(resetsAt),
  }))
  if (first === undefined) throw new Error('A reported quota needs at least one window.')
  return { _tag: 'Reported', readAt: stamp(readAt), windows: [first, ...rest] }
}

const clockAt = (start: string) => {
  let current = Date.parse(start)
  return {
    now: () => stamp(new Date(current).toISOString()),
    advance: (millis: number) => { current += millis },
  }
}

const claudeLaunch = 'claude --model {model} --session-id {session} {prompt}'
const codexLaunch = 'codex exec --model {model} {prompt}'
const claudeStaff = Schema.decodeUnknownSync(Staff)({ ...staff, launch: LaunchText.make(claudeLaunch) })
const hostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key], launch: LaunchText.make(claudeLaunch),
  subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
})
const pipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: StaffKey.make('staff:pipeline'), roles: [pipeline.key], launch: LaunchText.make(codexLaunch),
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
})

const query = { directory: '/tmp/project', env: { HOME: '/tmp/home' }, name: 'test' }

const withClaudeProject = async <A>(run: (project: Project) => Promise<A>, start = false): Promise<A> =>
  withJournal(async (path) => {
    const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal, [], claudeStaff)
      if (start) yield* startFixtureSession(journal, created.state)
      return yield* readOpenProject(journal)
    })))
    return run(project)
  })

const withTwoStaffProject = async <A>(run: (project: Project) => Promise<A>): Promise<A> =>
  withJournal(async (path) => {
    const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal)
      return yield* acceptStaffing(journal, created.state, {
        staff: new Map([[hostStaff.key, hostStaff], [pipelineStaff.key, pipelineStaff]]),
        subscriptions: new Map([[subscription.key, subscription]]),
      })
    })))
    return run(project)
  })

const journalState = (path: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path, 'Read')
  const project = yield* readOpenProject(journal)
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  return {
    read: project.read,
    events: events.map((event) => ({ number: event.number, line: event.line, move: event.move })),
  }
})))

test('usageReport reads a fresh quota with the latest session and request context', () =>
  withClaudeProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    const quota = reported('2026-12-16T10:00:00.000Z', [
      { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    const calls: Array<{ readonly provider: Provider; readonly context: QuotaContext }> = []
    const report = await usageReport(project, query, cache, async (provider, context) => {
      calls.push({ provider, context })
      return quota
    })
    expect(report).toEqual({ usage: { [String(claudeStaff.key)]: quota } })
    const member = projectStaff(project)[0]
    if (member === undefined) throw new Error('Expected the fixture staff.')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.provider).toBe('Claude')
    expect(calls[0]?.context.directory).toBe(query.directory)
    expect(calls[0]?.context.env).toEqual(query.env)
    expect(calls[0]?.context.now).toEqual(clock.now())
    expect(calls[0]?.context.session).toEqual(latestSession(project, member))
  }, true))

test('usageReport serves a cached quota within the cache TTL', () =>
  withClaudeProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    const first = reported('2026-12-16T10:00:00.000Z', [
      { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    const second = reported('2026-12-16T10:01:00.000Z', [
      { minutes: 300, used: 0.5, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    let reads = 0
    const reader: UsageReader = async () => { reads += 1; return reads === 1 ? first : second }
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(claudeStaff.key)]: first },
    })
    clock.advance(USAGE_CACHE_TTL_MS - 1)
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(claudeStaff.key)]: first },
    })
    expect(reads).toBe(1)
  }))

test('usageReport re-reads after the cache TTL', () =>
  withClaudeProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    const first = reported('2026-12-16T10:00:00.000Z', [
      { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    const second = reported('2026-12-16T10:01:00.000Z', [
      { minutes: 300, used: 0.5, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    let reads = 0
    const reader: UsageReader = async () => { reads += 1; return reads === 1 ? first : second }
    await usageReport(project, query, cache, reader)
    clock.advance(USAGE_CACHE_TTL_MS)
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(claudeStaff.key)]: second },
    })
    expect(reads).toBe(2)
  }))

test('usageReport re-reads once the cached earliest reset has passed within the TTL', () =>
  withClaudeProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    const first = reported('2026-12-16T10:00:00.000Z', [
      { minutes: 300, used: 0.25, resetsAt: '2026-12-16T10:00:10.000Z' },
      { minutes: 10080, used: 0.1, resetsAt: '2026-12-16T17:00:00.000Z' },
    ])
    const second = reported('2026-12-16T10:00:10.000Z', [
      { minutes: 300, used: 0.3, resetsAt: '2026-12-16T15:00:10.000Z' },
    ])
    let reads = 0
    const reader: UsageReader = async () => { reads += 1; return reads === 1 ? first : second }
    await usageReport(project, query, cache, reader)
    clock.advance(9_999)
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(claudeStaff.key)]: first },
    })
    expect(reads).toBe(1)
    clock.advance(1)
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(claudeStaff.key)]: second },
    })
    expect(reads).toBe(2)
  }))

test('usageReport caches Unavailable briefly', () =>
  withClaudeProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    let reads = 0
    const reader: UsageReader = async (): Promise<Quota> => {
      reads += 1
      return { _tag: 'Unavailable' }
    }
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(claudeStaff.key)]: { _tag: 'Unavailable' as const } },
    })
    clock.advance(UNAVAILABLE_CACHE_TTL_MS - 1)
    await usageReport(project, query, cache, reader)
    expect(reads).toBe(1)
    clock.advance(1)
    await usageReport(project, query, cache, reader)
    expect(reads).toBe(2)
  }))

test('usageReport shares one in-flight read for the same cache key', () =>
  withClaudeProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    const quota = reported('2026-12-16T10:00:00.000Z', [
      { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    let release: (quota: Quota) => void = () => {}
    const pending = new Promise<Quota>((resolve) => { release = resolve })
    let reads = 0
    const reader: UsageReader = async () => { reads += 1; return pending }
    const first = usageReport(project, query, cache, reader)
    const second = usageReport(project, query, cache, reader)
    expect(reads).toBe(1)
    release(quota)
    const [one, two] = await Promise.all([first, second])
    expect(reads).toBe(1)
    expect(one).toEqual({ usage: { [String(claudeStaff.key)]: quota } })
    expect(two).toEqual(one)
  }))

test('usageReport includes every current staff key', () =>
  withTwoStaffProject(async (project) => {
    const clock = clockAt('2026-12-16T10:00:00.000Z')
    const cache = createUsageCache({ now: clock.now })
    const quotas: Readonly<Record<string, Quota>> = {
      Claude: reported('2026-12-16T10:00:00.000Z', [
        { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
      ]),
      Codex: reported('2026-12-16T10:00:00.000Z', [
        { minutes: 10080, used: 0.1, resetsAt: '2026-12-16T17:00:00.000Z' },
      ]),
    }
    const providers: Provider[] = []
    const reader: UsageReader = async (provider) => {
      providers.push(provider)
      return quotas[provider] ?? { _tag: 'Unavailable' }
    }
    const report = await usageReport(project, query, cache, reader)
    expect(Object.keys(report.usage).sort()).toEqual(
      [String(hostStaff.key), String(pipelineStaff.key)].sort(),
    )
    expect(report.usage[hostStaff.key]).toEqual(quotas['Claude'])
    expect(report.usage[pipelineStaff.key]).toEqual(quotas['Codex'])
    expect(providers.sort()).toEqual(['Claude', 'Codex'])
  }))

test('usageReport shares one Claude read across staff on the same subscription account', () =>
  withJournal(async (path) => {
    const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal)
      const pipelineClaude = Schema.decodeUnknownSync(Staff)({
        ...pipelineStaff, launch: LaunchText.make(claudeLaunch),
      })
      return yield* acceptStaffing(journal, created.state, {
        staff: new Map([[hostStaff.key, hostStaff], [pipelineClaude.key, pipelineClaude]]),
        subscriptions: new Map([[subscription.key, subscription]]),
      })
    })))
    const cache = createUsageCache({ now: clockAt('2026-12-16T10:00:00.000Z').now })
    const quota = reported('2026-12-16T10:00:00.000Z', [
      { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
    ])
    let reads = 0
    const report = await usageReport(project, query, cache, async () => { reads += 1; return quota })
    expect(reads).toBe(1)
    expect(Object.keys(report.usage).sort()).toEqual(
      projectStaff(project).map(({ key }) => String(key)).sort(),
    )
  }))

test('usageReport returns Unavailable for a staff member with no known provider', () =>
  withJournal(async (path) => {
    const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      yield* create(journal)
      return yield* readOpenProject(journal)
    })))
    const cache = createUsageCache({ now: clockAt('2026-12-16T10:00:00.000Z').now })
    let reads = 0
    const reader: UsageReader = async (): Promise<Quota> => {
      reads += 1
      return { _tag: 'Unavailable' }
    }
    expect(await usageReport(project, query, cache, reader)).toEqual({
      usage: { [String(staff.key)]: { _tag: 'Unavailable' as const } },
    })
    expect(reads).toBe(0)
  }))

test('encodeUsage encodes quota timestamps as ISO strings', () => {
  const quota = reported('2026-12-16T10:00:00.000Z', [
    { minutes: 300, used: 0.25, resetsAt: '2026-12-16T15:00:00.000Z' },
  ])
  const key = StaffKey.make('staff:worker')
  expect(encodeUsage({ usage: Object.fromEntries([[key, quota]]) })).toEqual({
    usage: Object.fromEntries([[key, {
      _tag: 'Reported' as const,
      readAt: Words.make('2026-12-16T10:00:00.000Z'),
      windows: [{
        usageWindow: WindowMinutes.make(300),
        used: WindowShare.make(0.25),
        resetsAt: Words.make('2026-12-16T15:00:00.000Z'),
      }],
    }]]),
  })
})

test('GET /api/project/usage returns Unavailable for every current staff key without touching the journal', () =>
  withJournal(async (path) => {
    const root = dirname(dirname(path))
    mkdirSync(root, { recursive: true })
    expect(Bun.spawnSync(['git', 'init', '-q', root]).exitCode).toBe(0)
    const home = join(root, 'home')
    const claudeConfig = join(root, 'claude')
    const codexHome = join(root, 'codex')
    const t3Home = join(root, 't3')
    for (const dir of [home, claudeConfig, codexHome, t3Home]) mkdirSync(dir, { recursive: true })
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal)
      yield* acceptStaffing(journal, created.state, {
        staff: new Map([[hostStaff.key, hostStaff], [pipelineStaff.key, pipelineStaff]]),
        subscriptions: new Map([[subscription.key, subscription]]),
      })
    })))
    const before = await journalState(path)
    const server = await startTestServer(path, {
      HOME: home,
      CLAUDE_CONFIG_DIR: claudeConfig,
      CODEX_HOME: codexHome,
      T3CODE_HOME: t3Home,
    }, 0)
    let status = 0
    let cacheControl: string | null = null
    let body: unknown
    try {
      const response = await fetch(new URL('/api/project/usage', server.url))
      status = response.status
      cacheControl = response.headers.get('cache-control')
      body = await response.json()
    } finally { server.stop() }
    expect(status).toBe(200)
    expect(cacheControl).toBe('no-store')
    expect(body).toEqual({
      usage: {
        [String(hostStaff.key)]: { _tag: 'Unavailable' },
        [String(pipelineStaff.key)]: { _tag: 'Unavailable' },
      },
    })
    expect(await journalState(path)).toEqual(before)
  }))
