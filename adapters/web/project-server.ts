import { join } from 'node:path'
import { Effect, Exit, Schema } from 'effect'
import { Authority, CommitSubmission } from '../../core/actions/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { runReadyTaskCommands, runTaskCommands } from '../../core/effects/project-commands.ts'
import { ProjectCredential, ReadPosition, Refusal, Rationale, Name, Human, refuse } from '../../core/schema/project.ts'
import { readProject } from '../../core/actions/staff-session.ts'
import { withProjectEnv } from '../../core/services/project.ts'
import { openProjectJournal, PROJECT_FORMAT } from '../../core/services/project.ts'
import { activationOwner, liveProjectBootstrap, projectActivationOperations, projectDirectoryAt, resumeProjectActivation } from '../live/activation.ts'
import { projectRuns } from '../live/project-runs.ts'
import { liveTaskCommands } from '../live/task-commands.ts'
import { projectActivationApproval, projectEvents, projectSnapshot, projectSubmission } from './project.ts'
import { terminalRequest } from './project-terminal.ts'

const html = await Bun.file(join(import.meta.dir, 'app', 'index.html')).text()
// The page's static files: the two stylesheets, the role icons and the terminal's vendor
// scripts (loaded when the first terminal opens). xterm.js ships in node_modules.
const pageFiles: Readonly<Record<string, readonly [string, string]>> = {
  '/onboarding.css': [join(import.meta.dir, 'app', 'onboarding.css'), 'text/css; charset=utf-8'],
  '/style.css': [join(import.meta.dir, 'app', 'style.css'), 'text/css; charset=utf-8'],
  '/vendor/role-icons.js': [join(import.meta.dir, 'vendor', 'role-icons.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.js': [join(import.meta.dir, '..', '..', 'node_modules', '@xterm', 'xterm', 'lib', 'xterm.js'), 'text/javascript; charset=utf-8'],
  '/vendor/xterm.css': [join(import.meta.dir, '..', '..', 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css'), 'text/css; charset=utf-8'],
  '/vendor/addon-fit.js': [join(import.meta.dir, '..', '..', 'node_modules', '@xterm', 'addon-fit', 'lib', 'addon-fit.js'), 'text/javascript; charset=utf-8'],
}

const failure = (refusal: Refusal) => Response.json(Schema.encodeSync(Refusal)(refusal), {
  status: refusal.code === 'WrongActor' || refusal.code === 'RetiredSession' ? 403 :
    refusal.code === 'Stale' || refusal.code === 'WrongMove' ? 409 : 400,
})
const invalid = () => failure(refuse('InvalidInput', Rationale.make('Use a checked project request.')))
const unavailable = () => failure(refuse('Unavailable', Rationale.make('The project server could not complete that operation.')))
const ownerName = (dir: string) => Effect.sync(() => {
  const git = Bun.spawnSync(['git', 'config', 'user.name'], { cwd: dir })
  return git.exitCode === 0 ? git.stdout.toString().trim() : ''
})
// The page runs in the owner's terminal; a staff report may carry its own project
// credential instead, as the CLI does.
const bearer = (request: Request): string | undefined =>
  /^Bearer\s+(\S+)$/iu.exec(request.headers.get('authorization') ?? '')?.[1]
// The owner of a project is its git name; before a project opens, the same git name is the
// owner who may submit the opening (B22).
const pageOwner = (journal: Parameters<typeof activationOwner>[0], name: string) =>
  Effect.matchEffect(activationOwner(journal, name), {
    onFailure: (failure) => failure.code === 'WrongMove' && failure.why.startsWith('Open the project first')
      ? Effect.succeed({ _tag: 'Human' as const, actor: Human.make({ name: Name.make(name) }) })
      : Effect.fail(failure),
    onSuccess: (actor) => Effect.succeed(actor),
  })

export const startProjectServer = async (dir: string, vars: Readonly<Record<string, string | undefined>>, port: number) => {
  const key = projectDirectoryAt(dir)
  const provideEnv = withProjectEnv(vars)
  const run = <A, E>(effect: Effect.Effect<A, E, Effect.Services<ReturnType<typeof openProjectJournal>>>) =>
    Effect.runPromiseExit(Effect.scoped(provideEnv(effect)))
  const entry = await run(Effect.flatMap(openProjectJournal(key, 'Read'), (journal) => journal.eventsAfter(ReadPosition.make(0))))
  if (Exit.isFailure(entry)) {
    const options = await Effect.runPromise(Effect.scoped(openProjectJournal(key, 'Read').pipe(
      provideEnv, Effect.result,
    )))
    throw new Error(options._tag === 'Failure' ? options.failure.why : 'Open the project first with work onboard open.')
  }
  const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'app', 'project-main.ts')], target: 'browser' })
  const script = built.outputs[0]
  if (!built.success || !script) throw new Error('Could not build the Project page.')
  const db = vars.ARISTOTELES_DB
  const commands = liveTaskCommands(dir)
  const launch = Effect.scoped(Effect.gen(function* () {
    const journal = yield* openProjectJournal(key, 'Write')
    yield* resumeProjectActivation(journal, projectActivationOperations(dir, journal, liveProjectBootstrap(dir, db, key)), 'resume')
  }))
  const reviews = Effect.scoped(Effect.flatMap(openProjectJournal(key, 'Write'), (journal) => projectRuns(dir, db, journal).review))
  const watched = Effect.gen(function* () {
    const journal = yield* openProjectJournal(key, 'Write')
    const project = yield* readOpenProject(journal)
    const operations = projectRuns(dir, db, journal)
    yield* Effect.result(runReadyTaskCommands(journal, commands))
    for (const session of project.sessions.values()) {
      if (session._tag !== 'Ended') yield* Effect.result(operations.sessions.observe(session.key))
    }
    yield* Effect.result(operations.review)
  })
  const server = Bun.serve({
    hostname: '127.0.0.1', port,
    async fetch(request, serving) {
      const url = new URL(request.url)
      if (url.origin !== serving.url.origin) return invalid()
      switch (url.pathname) {
        case '/health': return Response.json({ dir, format: PROJECT_FORMAT })
        case '/': return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
        case '/app.js': return new Response(script, { headers: { 'content-type': 'text/javascript; charset=utf-8' } })
        default: {
          const file = pageFiles[url.pathname]
          if (file) return new Response(Bun.file(file[0]), { headers: { 'content-type': file[1] } })
        }
      }
      if (!url.pathname.startsWith('/api/project/')) return new Response(null, { status: 404 })
      const write = request.method === 'POST' && url.pathname === '/api/project/submissions'
      // A terminal read and its keys are POSTs too; its own handler refuses any origin but this page.
      const typing = request.method === 'POST' && url.pathname === '/api/project/terminal'
      if (write ? request.headers.get('origin') !== serving.url.origin : request.method !== 'GET' && !typing) return invalid()
      const task = Effect.gen(function* () {
        const journal = yield* openProjectJournal(key, write ? 'Write' : 'Read')
        const token = bearer(request)
        const actor = token === undefined
          ? Effect.flatMap(ownerName(dir), (name) => pageOwner(journal, name))
          : Effect.flatMap(Effect.try({
            try: () => Schema.decodeUnknownSync(ProjectCredential)(token),
            catch: () => refuse('RetiredSession', Rationale.make('Use a current project credential.')),
          }), (credential) => projectRuns(dir, db, journal).authenticate(credential))
        const provide = Effect.provideService(Authority, { actor })
        yield* actor
        switch (url.pathname) {
          case '/api/project/snapshot': return yield* projectSnapshot(journal)
          case '/api/project/owner': return Response.json({ owner: yield* ownerName(dir) })
          case '/api/project/terminal': return yield* Effect.flatMap(readProject(journal), (project) => terminalRequest(dir, url, request, project))
          case '/api/project/events': {
            const text = url.searchParams.get('after')
            const after = Number(text)
            if (text === null || !/^\d+$/u.test(text) || !Schema.is(ReadPosition)(after)) return invalid()
            return yield* projectEvents(journal, after)
          }
          case '/api/project/activation-files': return yield* projectActivationApproval(journal, dir).pipe(provide)
          case '/api/project/submissions':
            if (!write) return invalid()
            return yield* projectSubmission(journal, request,
              reviews.pipe(provideEnv), launch.pipe(provideEnv),
              (taskKey) => Effect.scoped(Effect.flatMap(openProjectJournal(key, 'Write'), (current) => runTaskCommands(current, taskKey, commands)))
                .pipe(provideEnv)).pipe(provide,
              Effect.provideService(CommitSubmission, projectRuns(dir, db, journal).commitSubmission))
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
    url: server.url,
    stop: () => { clearInterval(timer); server.stop(true) },
  }
}
