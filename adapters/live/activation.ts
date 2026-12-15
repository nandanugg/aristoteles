import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import type { AuthenticatedActor } from '../../core/actions/project.ts'
import { observeActivation } from '../../core/actions/project-activation.ts'
import { acknowledgeSession, cancelSession, observeSession, readOpenProject, readProject, recordStaffCheck, reserveSession } from '../../core/actions/staff-session.ts'
import { hostRole,
  Address, ApprovedFiles, Rationale, ReadPosition, StaffSessionKey, staffOf, hostSession, hostReplacement, staffedIn, staffOfSession, refuse,
  type ApprovedFile, type Of, type Pane, type Project, type Refusal, type Staff, type StaffCheck,
} from '../../core/schema/project.ts'
import {
  currentHost, LaunchNonce, nameOfDatabase, projectLock, projectOriginals, removeProjectSession,
  type Committed, type Journal,
} from '../../core/services/project.ts'
import { openHostSession, proveHostSession } from './host-session.ts'
import { bootstrapPane, observeBootstrap, spawnProjectBootstrap, stopBootstrap } from './bootstrap.ts'
import { codexFallbackNames, contentOf, inventoryOf, manifestOf, markFile, preflight, restoreFile, safeEntry } from './markers.ts'
import { readSessionUsage } from './usage-store.ts'

export const projectDirectoryAt = (directory: string) => pathToFileURL(resolve(directory))

export const activationOwner = (journal: Journal): Effect.Effect<AuthenticatedActor, Refusal> =>
  Effect.map(readProject(journal), (project) =>
    ({ _tag: 'Human', actor: project.owner } as const))

const protectedIO = <A>(operation: () => A): Effect.Effect<A, Refusal> =>
  Effect.try({
    try: operation,
    catch: (error) => refuse('Unavailable', Rationale.make(error instanceof Error && error.message !== ''
      ? error.message : 'The activation operation could not be confirmed.')),
  })

const projectLaunch = (key: Of<typeof StaffSessionKey>): string => {
  const suffix = key.slice('session:'.length)
  if (!/^[a-f0-9]{32}$/.test(suffix)) throw new Error('Invalid bootstrap launch address')
  return suffix
}
type Observation = 'Running' | 'Ended' | 'Unknown'
export interface ProjectBootstrap {
  readonly observe: (key: Of<typeof StaffSessionKey>) => Effect.Effect<Observation, Refusal>
  readonly pane: (key: Of<typeof StaffSessionKey>) => Effect.Effect<Of<typeof Pane> | null, Refusal>
  readonly spawn: (key: Of<typeof StaffSessionKey>, nonce: Of<typeof LaunchNonce>, staff: Staff) => Effect.Effect<void, Refusal>
  readonly stop: (key: Of<typeof StaffSessionKey>) => Effect.Effect<void, Refusal>
}

export const liveProjectBootstrap = (dir: string, project: URL): ProjectBootstrap => ({
  observe: (key) => protectedIO(() => {
    const observed = observeBootstrap(dir, projectLaunch(key))
    return observed === 'live' ? 'Running' : observed === 'ended' ? 'Ended' : 'Unknown'
  }),
  pane: (key) => protectedIO(() => {
    const current = bootstrapPane(dir, projectLaunch(key))
    return current ? { _tag: 'Pane', id: Address.Pane.make(current.pane) } as const : null
  }),
  spawn: (key, nonce, staff) => protectedIO(() => spawnProjectBootstrap(dir, projectLaunch(key), nonce, staff, project)),
  stop: (key) => protectedIO(() => stopBootstrap(dir, projectLaunch(key))),
})

const entry = (file: ApprovedFile) => ({ path: file.path, hash: file.hash, before: file.before })
const inventory = (dir: string) => inventoryOf(dir, codexFallbackNames().names)
const original = (dir: string, file: ApprovedFile) => readFileSync(join(dir, file.path)).toString('latin1')
const unavailable = () => refuse('Unavailable', Rationale.make('Confirm the launch and its approved files before continuing.'))
const wrong = () => refuse('WrongMove', Rationale.make('That operation is unavailable in the current activation phase.'))
const retired = () => refuse('RetiredSession', Rationale.make('Use the current bound host and its own credential.'))
const withCheck = (committed: Committed, check: Committed): Committed => ({
  event: committed.event,
  following: [...committed.following, check.event, ...check.following],
  state: check.state,
})

export const projectActivationFiles = (dir: string): Effect.Effect<Of<typeof ApprovedFiles>, Refusal> =>
  protectedIO(() => {
    const scanned = inventory(dir)
    const manifest = manifestOf(dir, scanned.files)
    if (scanned.incomplete.length || manifest.unread.length) throw new Error('Incomplete marker inventory')
    return Schema.decodeUnknownSync(ApprovedFiles)(manifest.entries.map(({ path, hash, before }) => ({
      path, hash, before,
    })))
  })

export interface ActivationOperations {
  readonly activate: () => Effect.Effect<Committed, Refusal>
  readonly reserve: (key: Of<typeof StaffSessionKey>) => Effect.Effect<Committed, Refusal>
  readonly mark: Effect.Effect<void, Refusal>
  readonly spawn: Effect.Effect<void, Refusal>
  readonly acknowledge: (key: Of<typeof StaffSessionKey>, nonce: Of<typeof LaunchNonce>) => Effect.Effect<Committed, Refusal>
  readonly rollback: (why: Of<typeof Rationale>) => Effect.Effect<Committed, Refusal>
  readonly restore: Effect.Effect<void, Refusal>
  readonly reconcile: Effect.Effect<Committed | null, Refusal>
}

export const projectActivationOperations = (
  dir: string, journal: Journal, provider: ProjectBootstrap,
): ActivationOperations => {
  const locked = <A>(use: (project: Project) => Effect.Effect<A, Refusal>) =>
    Effect.scoped(Effect.gen(function* () {
      yield* Effect.mapError(projectLock(dir, nameOfDatabase(journal.database)), unavailable)
      return yield* Effect.flatMap(readOpenProject(journal), use)
    }))
  const candidate = (project: Project) => {
    const phase = project.phase
    const session = hostSession(project)
    return session?._tag === 'Starting' &&
      (phase._tag === 'Activating' || phase._tag === 'Active') ? session : null
  }
  const currentPane = (key: Of<typeof StaffSessionKey>) => Effect.gen(function* () {
    if ((yield* provider.observe(key)) !== 'Running') return yield* Effect.fail(retired())
    const pane = yield* provider.pane(key)
    return pane ?? (yield* Effect.fail(retired()))
  })
  const checkFiles = (files: readonly ApprovedFile[], marked: 'Required' | 'Optional') => protectedIO(() => {
    if (preflight(dir, files.map(entry), inventory(dir)).length) throw new Error('The approved files have changed')
    if (marked === 'Required' && files.some((file) =>
      safeEntry(dir, entry(file)) !== null || contentOf(original(dir, file), entry(file)) !== 'Marked'))
      throw new Error('Marks are incomplete')
  })
  // Ask the provider to stop and confirm it ended. Returns whether the stop had to be asked
  // for, so a passive ended observation is not recorded as an explicit stop.
  const stop = (key: Of<typeof StaffSessionKey>) => Effect.gen(function* () {
    if ((yield* provider.observe(key)) === 'Ended') return false
    yield* provider.stop(key)
    if ((yield* provider.observe(key)) !== 'Ended') return yield* Effect.fail(unavailable())
    return true
  })
  const restore = (project: Project) => Effect.gen(function* () {
    const phase = project.phase
    if (phase._tag !== 'RollingBack') return yield* Effect.fail(wrong())
    yield* protectedIO(() => {
      for (const file of phase.files) {
        const name = nameOfDatabase(journal.database)
        const outcome = restoreFile(dir, projectOriginals(name, journal.directory, phase.approvedIn), entry(file))
        if (outcome._tag === 'Unsafe' || outcome._tag === 'NoOriginal') throw new Error('Cannot restore the approved image')
      }
    })
  })
  const marker = (): string | null => {
    try {
      const value = JSON.parse(readFileSync(currentHost(dir, nameOfDatabase(journal.database)), 'utf8'))
      return typeof value === 'object' && value !== null ? value.key : null
    } catch { return null }
  }
  return {
    // Only a host that started in its own pane may bind itself. A host launched in a separate
    // pane has no current-host marker and keeps the existing launch/acknowledge path.
    activate: () => locked((project) => Effect.gen(function* () {
      const phase = project.phase
      const session = hostSession(project)
      if (phase._tag !== 'Activating' || session?._tag !== 'Live' || marker() !== session.key)
        return yield* Effect.fail(wrong())
      return yield* observeActivation(journal, project, {
        line: 'Project', from: 'Activating', move: 'next', input: { session: session.key },
      })
    })),
    reserve: (key) => locked((project) => Effect.gen(function* () {
      yield* protectedIO(() => { projectLaunch(key) })
      const phase = project.phase
      if (phase._tag !== 'Activating' && phase._tag !== 'Active') return yield* Effect.fail(wrong())
      const staff = staffOf(project, hostRole(project).key)
      if (!staff) return yield* Effect.fail(wrong())
      const previous = hostSession(project)
      let state = project
      if (previous && previous._tag !== 'Ended') {
        if (previous.key === key) return yield* Effect.fail(wrong())
        if (previous._tag === 'Live' && phase._tag === 'Active' && (yield* provider.observe(previous.key)) !== 'Ended')
          return yield* Effect.fail(wrong())
        const asked = yield* stop(previous.key)
        yield* protectedIO(() => removeProjectSession(dir, journal.directory, previous.key,
          nameOfDatabase(journal.database)))
        const retired = previous._tag === 'Starting'
          ? yield* cancelSession(journal, project, previous.key)
          : yield* Effect.gen(function* () {
            const events = yield* journal.eventsAfter(ReadPosition.make(0))
            const since = events.find((event) => event.line === 'Session' && event.key === previous.key)?.at.epochMilliseconds
            const previousStaff = staffOfSession(project, previous)
            if (!previousStaff) return yield* Effect.fail(unavailable())
            const usage = readSessionUsage(previous, previousStaff, dir, {
              since, until: Date.now(),
            })
            let ended = yield* observeSession(journal, project, previous.key, 'Ended', usage)
            const record = (check: Of<typeof StaffCheck>) => Effect.gen(function* () {
              const result = yield* Effect.result(recordStaffCheck(journal, ended.state, previous.key, check))
              if (Result.isSuccess(result) && result.success) ended = withCheck(ended, result.success)
            })
            if (asked) yield* record({ _tag: 'Stopped' })
            if (usage._tag === 'Reported') yield* record({ _tag: 'Counted' })
            return ended
          })
        state = retired.state
      }
      return yield* reserveSession(journal, state, key, staff, staffedIn(state))
    })),
    mark: locked((project) => Effect.gen(function* () {
      const phase = project.phase
      if (phase._tag !== 'Activating') return yield* Effect.fail(wrong())
      yield* checkFiles(phase.files, 'Optional')
      yield* protectedIO(() => {
        for (const file of phase.files) {
          const outcome = markFile(dir, projectOriginals(nameOfDatabase(journal.database), journal.directory, phase.approvedIn), entry(file))
          if (outcome._tag !== 'Written' && outcome._tag !== 'Done') throw new Error('Marking was interrupted')
        }
      })
    })),
    spawn: locked((project) => Effect.gen(function* () {
      const phase = project.phase
      const launch = candidate(project)
      if (!launch || (phase._tag !== 'Activating' && phase._tag !== 'Active')) return yield* Effect.fail(wrong())
      const observed = yield* provider.observe(launch.key)
      if (observed === 'Running') return
      if (observed !== 'Ended') return yield* Effect.fail(unavailable())
      const nonce = yield* openHostSession(dir, journal, launch.key)
      const launchStaff = staffOfSession(project, launch)
      if (!launchStaff) return yield* Effect.fail(wrong())
      yield* provider.spawn(launch.key, nonce, launchStaff)
    })),
    acknowledge: (key, nonce) => locked((project) => Effect.gen(function* () {
      const phase = project.phase
      const launch = candidate(project)
      if ((phase._tag !== 'Activating' && phase._tag !== 'Active') || launch?.key !== key)
        return yield* Effect.fail(retired())
      yield* proveHostSession(dir, journal, key, nonce)
      const pane = yield* currentPane(key)
      yield* checkFiles(phase.files, 'Required')
      const acked = yield* acknowledgeSession(journal, project, key, pane)
      const started = yield* Effect.result(recordStaffCheck(journal, acked.state, key, { _tag: 'Started' }))
      return Result.isSuccess(started) && started.success ? withCheck(acked, started.success) : acked
    })),
    rollback: (why) => locked((project) => observeActivation(journal, project, { line: 'Project', from: 'Activating', move: 'back', input: { why } })),
    restore: locked(restore),
    reconcile: locked((project) => Effect.gen(function* () {
      const phase = project.phase
      if (phase._tag === 'RollingBack') {
        yield* restore(project)
        const launch = hostSession(project)
        let state = project
        if (launch?._tag === 'Starting') {
          yield* stop(launch.key)
          yield* protectedIO(() => removeProjectSession(dir, journal.directory, launch.key,
            nameOfDatabase(journal.database)))
          state = (yield* cancelSession(journal, project, launch.key)).state
        }
        return yield* observeActivation(journal, state, { line: 'Project', from: 'RollingBack', move: 'back', input: {} })
      }
      if (phase._tag !== 'Active' && phase._tag !== 'Started') return null
      const launch = hostReplacement(project)
      if (launch._tag === 'Starting') {
        if (phase._tag === 'Active' && (yield* provider.observe(launch.key)) !== 'Ended') return null
        yield* stop(launch.key)
        yield* protectedIO(() => removeProjectSession(dir, journal.directory, launch.key,
          nameOfDatabase(journal.database)))
        return yield* cancelSession(journal, project, launch.key)
      }
      yield* protectedIO(() => {
        for (const previous of project.sessions.values()) {
          if (previous._tag === 'Ended' && previous.staff === staffOf(project, hostRole(project).key)?.key && previous.startedIn > phase.approvedIn)
            removeProjectSession(dir, journal.directory, previous.key, nameOfDatabase(journal.database))
        }
      })
      return null
    })),
  }
}

export const newProjectLaunch = (): Of<typeof StaffSessionKey> => StaffSessionKey.make('session:' + randomBytes(16).toString('hex'))

export const resumeProjectActivation = (
  journal: Journal, operations: ActivationOperations, action: 'resume' | 'relaunch' | 'rollback',
): Effect.Effect<void, Refusal> => Effect.gen(function* () {
  const project = yield* readOpenProject(journal)
  const phase = project.phase
  if (action === 'rollback') {
    if (phase._tag !== 'RollingBack') yield* operations.rollback(Rationale.make('The owner canceled activation.'))
    yield* operations.reconcile
    return
  }
  if (phase._tag === 'RollingBack') { yield* operations.reconcile; return }
  if (phase._tag === 'Onboarding') return yield* Effect.fail(wrong())
  if (phase._tag === 'Activating') yield* operations.mark
  // The pasted host binds the pane it already runs in. The marker is written by that self-start,
  // so an old separately launched host keeps the reserve/spawn path.
  if (phase._tag === 'Activating' && (yield* Effect.result(operations.activate()))._tag === 'Success')
    return
  const session = hostSession(project)
  let reserved = false
  if (action === 'relaunch' || (phase._tag === 'Activating' && (session === undefined || session._tag === 'Live'))) {
    yield* operations.reserve(newProjectLaunch())
    reserved = true
  } else if (phase._tag === 'Active' || phase._tag === 'Started') {
    yield* operations.reconcile
    return
  }
  if (reserved || action === 'relaunch' || session?._tag === 'Starting') yield* operations.spawn
})
