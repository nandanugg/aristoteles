import { Database } from 'bun:sqlite'
import { readFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { Cause, DateTime, Effect, Exit, Result, Schema, type Scope } from 'effect'
import { Authority, CommitSubmission, syncGuidance, withStaffProbe } from '../../core/actions/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { runReadyTaskCommands, runTaskCommands } from '../../core/effects/project-commands.ts'
import { ProjectName, ReadPosition, Refusal, Rationale, Owner, StaffSessionKey, refuse, type Of } from '../../core/schema/project.ts'
import { ProjectCredential } from '../../core/services/project.ts'
import { readProject } from '../../core/actions/staff-session.ts'
import { projectLock } from '../../core/services/project.ts'
import { guidancePath, GUIDANCE_APPLICATION, GUIDANCE_FORMAT, journalGuidance, openProjectJournal, PROJECT_FORMAT } from '../../core/services/project.ts'
import { activationOwner, liveProjectBootstrap, projectActivationOperations, projectDirectoryAt, resumeProjectActivation } from '../live/activation.ts'
import { briefedProjectBootstrap } from '../live/bootstrap.ts'
import { projectRuns } from '../live/project-runs.ts'
import { withStaffBrief } from '../words/project.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { folderProjectsResponse, listFolderProjects, openFolderProject } from './folder-projects.ts'
import { projectActivationApproval, projectEvents, projectSnapshot, projectSubmission } from './project.ts'
import { observeLiveness, projectLiveness } from './project-liveness.ts'
import { watchStopped } from './project-stop.ts'
import { createUsageCache, encodeUsage, usageReport } from './project-usage.ts'
import { terminalRequest } from './project-terminal.ts'
import { readThreadNames } from './thread-read.ts'

const html = readFileSync(join(import.meta.dir, 'app', 'index.html'), 'utf8')
// The page's static assets: the three stylesheets, the alert chime, the role icons and the
// terminal's vendor scripts (loaded when the first terminal opens). xterm.js ships in
// node_modules.
const pageFiles: Readonly<Record<string, readonly [string, string]>> = {
  '/onboarding.css': [join(import.meta.dir, 'app', 'onboarding.css'), 'text/css; charset=utf-8'],
  '/style.css': [join(import.meta.dir, 'app', 'style.css'), 'text/css; charset=utf-8'],
  '/work-page.css': [join(import.meta.dir, 'app', 'work-page.css'), 'text/css; charset=utf-8'],
  '/chime.wav': [join(import.meta.dir, 'app', 'chime.wav'), 'audio/wav'],
  '/vendor/role-icons.js': [join(import.meta.dir, 'vendor', 'role-icons.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.js': [join(import.meta.dir, '..', '..', 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': [join(import.meta.dir, '..', '..', 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': [join(import.meta.dir, '..', '..', 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'), 'text/javascript; charset=utf-8'],
}

// The page's files never let another page frame them (a frame could trick a click). Every page
// asset, stylesheets and vendor scripts included, is served through this one response, so a new
// static route cannot be the one file without the framing refusal.
const frameless = {
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
} as const
const pageFile = (path: string): Response | undefined => {
  const file = pageFiles[path]
  return file === undefined ? undefined : new Response(Bun.file(file[0]), {
    headers: { 'content-type': file[1], ...frameless },
  })
}

// An address of an interface of this machine, checked as an IPv4 or IPv6 literal. The OS
// reports addresses as strings; the page admits and prints them through this checked word.
const NetworkAddress = Schema.String.check(
  Schema.isPattern(/^[0-9a-f:.]+$/iu),
  Schema.makeFilter((value) => isIP(value) !== 0),
).pipe(Schema.brand('NetworkAddress'))
// A link-local or zone-scoped address names one interface, not this machine: another
// machine cannot open it, so it is neither printed nor admitted. IPv4 169.254/16 is link-local.
const reachable = (address: {
  readonly address: string; readonly family: string; readonly internal: boolean; readonly scopeid?: number
}): boolean => {
  if (address.internal || address.address.includes('%')) return false
  if (/^169\.254\./u.test(address.address)) return false
  const ipv6 = String(address.family) === 'IPv6' || String(address.family) === '6'
  return !ipv6 || ((address.scopeid ?? 0) === 0 && !/^fe80:/iu.test(address.address))
}
// The addresses of this machine's network interfaces (IPv4 and IPv6, not loopback): another
// machine opens the page at one of them. Read on each call, since an address can change.
export const networkAddresses = (): ReadonlyArray<Of<typeof NetworkAddress>> =>
  Object.values(networkInterfaces()).flatMap((list) => list ?? [])
    .filter(reachable)
    .map((address) => Schema.decodeUnknownSync(NetworkAddress)(address.address))
// A URL names an IPv6 address in brackets.
const hostOfAddress = (address: Of<typeof NetworkAddress>) =>
  address.includes(':') ? `[${address}]` : address
// The names that a request may give this server in its Host header and its Origin.
const ownNames = (): ReadonlyArray<string> =>
  ['localhost', '127.0.0.1', '[::1]', ...networkAddresses().map(hostOfAddress)]
const requestAuthority = (request: Request, port: number): URL | undefined => {
  const host = request.headers.get('host')
  if (!host) return undefined
  try {
    const url = new URL(`http://${host}`)
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return undefined
    if (Number(url.port || 80) !== port) return undefined
    return url
  } catch { return undefined }
}
const isOwnName = (hostname: string): boolean =>
  ownNames().some((name) => name.toLowerCase() === hostname.toLowerCase())
export const ownHost = (request: Request, port: number): boolean => {
  const authority = requestAuthority(request, port)
  return authority !== undefined && isOwnName(authority.hostname)
}
// An act and a terminal request come from the page of this server, never from another page.
export const ownOrigin = (request: Request, port: number): boolean => {
  const originText = request.headers.get('origin')
  const authority = requestAuthority(request, port)
  if (originText === null || authority === undefined) return false
  try {
    const origin = new URL(originText)
    return origin.protocol === 'http:' && origin.origin === originText &&
      Number(origin.port || 80) === port && origin.hostname.toLowerCase() === authority.hostname.toLowerCase() &&
      isOwnName(origin.hostname)
  } catch { return false }
}
const foreignHost = () => new Response('Open the address work start printed.', { status: 403 })
const foreignPage = () => new Response('Open the page that this server serves.', { status: 403 })
export const localProjectUrl = (port: number): URL => new URL(`http://127.0.0.1:${port}/`)
// The local address first, then every address another machine can use.
export const projectUrls = (port: number): { readonly url: URL; readonly urls: readonly URL[] } => {
  const url = localProjectUrl(port)
  return { url, urls: [url, ...networkAddresses().map((address) => new URL(`http://${hostOfAddress(address)}:${port}/`))] }
}

const failure = (refusal: Refusal) => Response.json(Schema.encodeSync(Refusal)(refusal), {
  status: refusal.code === 'WrongActor' || refusal.code === 'RetiredSession' ? 403 :
    refusal.code === 'Stale' || refusal.code === 'WrongMove' ? 409 : 400,
})
const invalid = () => failure(refuse('InvalidInput', Rationale.make('Use a checked project request.')))
const unavailable = () => failure(refuse('Unavailable', Rationale.make('The project server could not complete that operation.')))
// The page runs in the owner's terminal; a staff report may carry its own project
// credential instead, as the CLI does.
const bearer = (request: Request): string | undefined =>
  /^Bearer\s+(\S+)$/iu.exec(request.headers.get('authorization') ?? '')?.[1]
// The owner is the human at the page. A project that is not open yet has no recorded
// owner, so the same name-less Human may submit its opening.
const pageOwner = (journal: Parameters<typeof activationOwner>[0]) =>
  Effect.matchEffect(activationOwner(journal), {
    onFailure: (failure) => {
      if (failure.code !== 'WrongMove' || !failure.why.startsWith('Open the project first')) return Effect.fail(failure)
      return Effect.succeed({ _tag: 'Human' as const, actor: Owner.make({ _tag: 'Human' }) })
    },
    onSuccess: (actor) => Effect.succeed(actor),
  })

// The opening is the one move before a project exists, so its commit takes the same lock as
// the provider. Its own fold checks that the journal is still empty; reading an open project
// here would refuse the first move.
const pageCommit = (
  dir: string, name: ProjectName, existing: typeof CommitSubmission.Service,
): typeof CommitSubmission.Service => (request, actor, commit, preview) => {
  if (request.line !== 'Project' || request.move !== 'open') return existing(request, actor, commit, preview)
  return Effect.scoped(Effect.gen(function* () {
    yield* projectLock(dir, name)
    return yield* commit
  }))
}

let guidanceProblem: string | undefined

const withGuidanceStatus = (response: Response): Response => {
  if (!guidanceProblem) return response
  const headers = new Headers(response.headers)
  headers.set('x-project-status', encodeURIComponent(guidanceProblem))
  return new Response(response.body, { status: response.status, headers })
}

const guidanceHealth = (dir: string): { readonly format: number; readonly ok: boolean } => {
  const path = guidancePath(dir)
  try {
    const db = new Database(path, { readonly: true })
    try {
      const { user_version } = db.query<{ user_version: number }, []>('PRAGMA user_version').get()!
      const { application_id } = db.query<{ application_id: number }, []>('PRAGMA application_id').get()!
      return { format: user_version, ok: user_version === GUIDANCE_FORMAT && application_id === GUIDANCE_APPLICATION }
    } finally { db.close() }
  } catch { return { format: 0, ok: false } }
}

export const startProjectServer = async (
  dir: string, name: ProjectName, vars: Readonly<Record<string, string | undefined>>, port: number,
) => {
  const key = projectDirectoryAt(dir)
  const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) => Effect.runPromiseExit(Effect.scoped(effect))
  // `work start` also serves a directory before a project exists: Create makes the journal,
  // and an empty journal folds to no project, which the page shows as its opening. A journal
  // of another format is refused here, before the page is served.
  const opened = await Effect.runPromise(Effect.scoped(Effect.result(
    Effect.flatMap(openProjectJournal(key, name, 'Create', vars), (journal) => journal.eventsAfter(ReadPosition.make(0))),
  )))
  if (opened._tag === 'Failure') throw new Error(opened.failure.why)
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'app', 'project-main.ts')], target: 'browser' })
  const script = built.outputs[0]
  if (!built.success || !script) throw new Error('Could not build the Project page.')
  const commands = liveTaskCommands(dir)
  const usageCache = createUsageCache()
  const launch = Effect.scoped(Effect.gen(function* () {
    const journal = yield* openProjectJournal(key, name, 'Write', vars)
    yield* resumeProjectActivation(journal, projectActivationOperations(dir, journal,
      briefedProjectBootstrap(dir, key, liveProjectBootstrap(dir), withStaffBrief)), 'resume')
  }))
  const reviews = Effect.scoped(Effect.flatMap(openProjectJournal(key, name, 'Write', vars),
    (journal) => projectRuns(dir, journal, vars, undefined, withStaffBrief).review))
  const watched = Effect.gen(function* () {
    const journal = yield* openProjectJournal(key, name, 'Write', vars)
    // A newer shared guidance version lands before this tick reads the project; a failure is
    // kept for /health so the page can name it instead of silently serving stale guidance.
    const synced = yield* Effect.result(syncGuidance(journal))
    guidanceProblem = Result.isFailure(synced)
      ? `${synced.failure.code} · ${synced.failure.why}`
      : synced.success.notices[0] === undefined ? undefined : String(synced.success.notices[0])
    const guidance = journalGuidance(journal).snapshot()
    const project = yield* readOpenProject(journal)
    const operations = projectRuns(dir, journal, vars, undefined, withStaffBrief)
    yield* Effect.result(runReadyTaskCommands(journal, commands))
    // One bad marker path must not skip the ordinary observations or the review pass: a failed
    // stop read is logged and the tick goes on without a paused set. `Exit` also isolates a
    // thrown error, which `Effect.result` would let escape as a defect.
    const stopped = yield* Effect.exit(watchStopped(dir, name, journal, project))
    if (Exit.isFailure(stopped)) console.error('The stop watcher failed:', Cause.pretty(stopped.cause))
    const paused = Exit.isSuccess(stopped) ? stopped.value : new Set<Of<typeof StaffSessionKey>>()
    for (const session of project.sessions.values()) {
      if (session._tag !== 'Ended' && !paused.has(session.key)) yield* Effect.result(operations.sessions.observe(session.key))
    }
    yield* Effect.result(operations.review)
    // Best-effort runner observations for live or paused staff sessions. The liveness record's
    // cached observation throttles probes; failures are logged without request data or secrets.
    const now = yield* DateTime.now
    const liveness = yield* Effect.exit(Effect.sync(() =>
      observeLiveness(dir, name, project, guidance, now, vars)))
    if (Exit.isFailure(liveness)) {
      const error = Cause.squash(liveness.cause)
      console.error('The liveness watcher failed:', error instanceof Error ? error.message : 'Unknown error.')
    }
  })
  const server = Bun.serve({
    // Every interface: `::` accepts both IPv4 and IPv6 on this platform (Bun's 0.0.0.0 is
    // IPv4 only), so every network address printed below is reachable.
    hostname: '::', port,
    async fetch(request, serving) {
      const requestPort = serving.port ?? Number(serving.url.port)
      // A page of another name that points to this machine (DNS rebinding) reads nothing.
      if (!ownHost(request, requestPort)) return foreignHost()
      const url = new URL(request.url)
      // Every act is a POST; a terminal request that crosses origins carries an Origin. Both
      // come only from this page, so another page in the same browser can neither act nor read
      // a terminal.
      if (request.method === 'POST' && !ownOrigin(request, requestPort)) return foreignPage()
      // The terminal is POST-only from this page's exact Origin, whatever the method: a browser
      // GET carries no Origin, and a GET with one is refused here with the same 403.
      if (url.pathname === '/api/project/terminal' &&
          (request.method !== 'POST' || !ownOrigin(request, requestPort))) return foreignPage()
      switch (url.pathname) {
        case '/health': return Response.json({ dir, name, format: PROJECT_FORMAT, guidance: guidanceHealth(dir), status: guidanceProblem ?? 'ok' })
        case '/open':
          return request.method === 'GET'
            ? openFolderProject(dir, name, url.searchParams.get('project'), vars)
            : new Response(null, { status: 405 })
        case '/':
        case '/projects': return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', ...frameless } })
        case '/app.js': return new Response(script, { headers: { 'content-type': 'text/javascript; charset=utf-8', ...frameless } })
        default: {
          const file = pageFile(url.pathname)
          if (file) return file
        }
      }
      if (!url.pathname.startsWith('/api/project/')) return new Response(null, { status: 404 })
      const write = request.method === 'POST' && url.pathname === '/api/project/submissions'
      const terminal = url.pathname === '/api/project/terminal'
      if (request.method !== 'GET' && !write && !terminal) return invalid()
      if (url.pathname === '/api/project/projects')
        return folderProjectsResponse(await listFolderProjects(dir, vars))
      const task = Effect.gen(function* () {
        const journal = yield* openProjectJournal(key, name, write ? 'Write' : 'Read', vars)
        const runs = projectRuns(dir, journal, vars, undefined, withStaffBrief)
        const token = bearer(request)
        const actor = token === undefined
          ? pageOwner(journal)
          : Effect.flatMap(Effect.try({
            try: () => Schema.decodeUnknownSync(ProjectCredential)(token),
            catch: () => refuse('RetiredSession', Rationale.make('Use a current project credential.')),
          }), (credential) => runs.authenticate(credential))
        const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
          Effect.provideService(Authority, { actor }),
          withStaffProbe(runs.staffProbe),
        )
        yield* actor
        switch (url.pathname) {
          case '/api/project/snapshot': return withGuidanceStatus(yield* projectSnapshot(journal))
          case '/api/project/owner': return Response.json({ owner: 'the owner' })
          case '/api/project/threads': return yield* Effect.flatMap(readProject(journal), (project) => {
            const reads = readThreadNames(dir, project, vars)
            const threads = Object.fromEntries([...reads].map(([key, read]) => [
              key, { name: read.name, href: read.href },
            ]))
            return Effect.succeed(Response.json({ threads }, { headers: { 'cache-control': 'no-store' } }))
          })
          case '/api/project/liveness': return yield* projectLiveness(journal, dir, name)
          case '/api/project/terminal': return yield* Effect.flatMap(readProject(journal), (project) => terminalRequest(dir, url, request, project))
          case '/api/project/usage': return yield* Effect.flatMap(readProject(journal), (project) =>
            Effect.promise(async () => Response.json(encodeUsage(await usageReport(
              project, { directory: dir, env: vars, name: String(name) }, usageCache,
            )), { headers: { 'cache-control': 'no-store' } })))
          case '/api/project/events': {
            const text = url.searchParams.get('after')
            const after = Number(text)
            if (text === null || !/^\d+$/u.test(text) || !Schema.is(ReadPosition)(after)) return invalid()
            return withGuidanceStatus(yield* projectEvents(journal, after))
          }
          case '/api/project/activation-files': return yield* projectActivationApproval(journal, dir).pipe(provide)
          case '/api/project/submissions': {
            if (!write) return invalid()
            const submission = projectSubmission(journal, request, reviews, launch,
              (taskKey) => Effect.scoped(Effect.flatMap(openProjectJournal(key, name, 'Write', vars),
                (current) => runTaskCommands(current, taskKey, commands)))).pipe(provide)
            // The opening is the one move before a project exists: its commit is a plain append
            // under the project lock. Every later submission goes through the live commit
            // (its review-stop preflight).
            return withGuidanceStatus(yield* submission.pipe(
              Effect.provideService(CommitSubmission, pageCommit(dir, name, runs.commitSubmission))))
          }
          default: return new Response(null, { status: 404 })
        }
      }).pipe(Effect.catch((error) => Effect.succeed(failure(error))))
      const result = await run(task)
      return Exit.isSuccess(result) ? result.value : unavailable()
    },
  })
  let checking = false
  const timer = setInterval(async () => {
    if (checking) return
    checking = true
    try { await run(watched) } finally { checking = false }
  }, 250)
  return {
    ...projectUrls(Number(server.port)),
    stop: () => { clearInterval(timer); server.stop(true) },
  }
}
