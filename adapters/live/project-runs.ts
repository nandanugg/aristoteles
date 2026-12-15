import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Effect, Result, Schema } from 'effect'
import { recordObserved, type AuthenticatedActor, type CommitSubmission } from '../../core/actions/project.ts'
import { acknowledgeSession, readOpenProject, recordStaffCheck, reserveSession } from '../../core/actions/staff-session.ts'
import {
  Address, EventNumber, FilePath, LaunchText, LiveSession, Name, boundHostSession, hostRole, ProposalKey, Rationale, ReadPosition, StaffSessionKey, TaskKey,
  pendingContract, pendingFix, refuse, staffOf, runnerId, staffOfSession, staffedIn, taskReviewer, type Of, type RoleKey, Runner as EngineRunner, type Project, type Refusal, type Staff, type StaffCheck, type StaffSession, type StoredEvent,
} from '../../core/schema/project.ts'
import {
  currentHost, currentRunner, digest, HostCredential, LaunchNonce, LaunchVerifier, nameOfDatabase, projectLock,
  ProjectCredential, runArea, runAreaRelative, stopArea,
} from '../../core/services/project.ts'
import type { Committed, Journal } from '../../core/services/project.ts'
import { reviewCohort } from '../../core/state/host-review.ts'
import { liveProjectBootstrap } from './activation.ts'
import { hostSessionCredentials } from './host-session.ts'
import { bootstrapPane, observeBootstrap, paneObserved } from './bootstrap.ts'
import { launchNextReview, type Reviews } from './proposal.ts'
import { runnerFor, runners } from './runner.ts'
import { recordSessionChecks, staffSessionOperations, type Sessions } from './staff-session.ts'
import { staffForRole } from './staff-model.ts'
import { readSessionUsage } from './usage-store.ts'
import { guideText } from '../../guides/registry.ts'
import type { ProjectName } from '../../core/schema/project.ts'

const sessionFields = Schema.TaggedStruct('Session', { key: StaffSessionKey })
const Run = Schema.Union([
  Schema.TaggedStruct('Staff', { session: sessionFields, verifier: LaunchVerifier, proof: LaunchVerifier }),
  Schema.TaggedStruct('Review', {
    session: sessionFields, verifier: LaunchVerifier, queuedIn: EventNumber,
    line: Schema.Union([Schema.TaggedStruct('Task', { key: TaskKey }), Schema.TaggedStruct('Proposal', { key: ProposalKey })]),
  }),
])
const decode = Schema.decodeUnknownSync(Run, { onExcessProperty: 'error' })
const encode = Schema.encodeSync(Run)
// The reviewer credential a superseding acceptance stops. The intent outlives the process
// that wrote it, so a restart can recover an assignment whose child is gone. It is a plain
// run file, not a project state: no tag is added to the ruled vocabulary.
const StopIntent = Schema.Struct({
  session: sessionFields,
  queuedIn: EventNumber,
  line: Schema.TaggedStruct('Task', { key: TaskKey }),
})
const decodeStop = Schema.decodeUnknownSync(StopIntent, { onExcessProperty: 'error' })
const encodeStop = Schema.encodeSync(StopIntent)
// The session `work session start` reserved in the host's own pane. Its run has no bootstrap
// session, so the pane itself is the observation.
const HostMarker = Schema.Struct({ key: StaffSessionKey, address: EngineRunner })
const decodeHostMarker = Schema.decodeUnknownSync(HostMarker)
const readCurrentHost = (dir: string, name: ProjectName) => {
  try { return decodeHostMarker(JSON.parse(readFileSync(currentHost(dir, name), 'utf8'))) }
  catch { return null }
}
type StoppedReview = Readonly<{
  queuedIn: Of<typeof EventNumber>
  session: Of<typeof StaffSessionKey>
  line: { readonly _tag: 'Task'; readonly key: Of<typeof TaskKey> }
}>
const suffix = (key: Of<typeof StaffSessionKey>) => {
  const suffix = key.slice('session:'.length)
  if (!/^[a-f0-9]{32}$/u.test(suffix)) throw new Error('Invalid project session key')
  return suffix
}
const retired = () => refuse('RetiredSession', Rationale.make('Use the current project session or fresh review credential.'))
const perform = <A>(run: () => A): Effect.Effect<A, Refusal> => Effect.try({
  try: run,
  catch: (error) => refuse('Unavailable', Rationale.make(error instanceof Error && error.message !== ''
    ? error.message : 'The project session provider could not complete that operation.')),
})

const assigned = (project: Project, run: Extract<Of<typeof Run>, { _tag: 'Review' }>) => {
  const { line, queuedIn } = run
  if (line._tag === 'Proposal') {
    const phase = project.proposals.get(line.key)?.phase
    return phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
      phase.assignment.actor.key === run.session.key && phase.assignment.queuedIn === queuedIn
  }
  const phase = project.tasks.get(line.key)?.phase
  if (phase?._tag === 'Requested' && phase.work._tag === 'Review')
    return phase.work.assignment.actor.key === run.session.key && phase.work.assignment.queuedIn === queuedIn
  return phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
    phase.assignment.actor.key === run.session.key && phase.assignment.queuedIn === queuedIn
}

const current = (project: Project, run: Of<typeof Run>, markedHost = false): AuthenticatedActor | null => {
  const session = project.sessions.get(run.session.key)
  if (session?._tag !== 'Live') return null
  if (run._tag === 'Staff') {
    const assigned = staffOfSession(project, session)
    return markedHost && assigned?.roles.includes(hostRole(project).key)
      ? { _tag: 'Host', session } : { _tag: 'Staff', session }
  }
  if (!assigned(project, run)) return null
  const { line, queuedIn } = run
  const actor = { _tag: 'Review', queuedIn, session } as const
  return line._tag === 'Task' ? { ...actor, line: 'Task', key: line.key } : { ...actor, line: 'Proposal', key: line.key }
}

const newKey = () => randomBytes(16).toString('hex')

// An assigned review child the exact plan releases (a superseded task review) or removes (a
// proposal withdrawn with its task). Every stop carries the durable intent the restart reads
// and the run line whose child it may stop.
type ReviewStop = Readonly<{
  readonly intent: StoppedReview
  readonly child: { readonly _tag: 'Task' } | { readonly _tag: 'Proposal'; readonly key: Of<typeof ProposalKey> }
  readonly restore: 'Restore' | 'Keep'
}>

// The exact side effects the previewed moves have on assigned reviews. The plan is the same
// one the commit folds, so a direct drop and an owner-confirmed relayed one are read alike.
const plannedStops = (project: Project, planned: readonly StoredEvent[]): readonly ReviewStop[] => {
  const stops = new Map<string, ReviewStop>()
  const add = (stop: ReviewStop) => {
    const id = String(stop.intent.queuedIn) + '\0' + stop.intent.session + '\0' + stop.child._tag +
      (stop.child._tag === 'Proposal' ? stop.child.key : '')
    if (!stops.has(id)) stops.set(id, stop)
  }
  for (const move of planned) {
    // A released task review keeps its assignment in the queue; a failed append gives it back
    // the child the stop took.
    if (move.line === 'Task' && move.from === 'Reviewing' && move.move === 'release') {
      const phase = project.tasks.get(move.key)?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') continue
      const { queuedIn, actor } = phase.assignment
      add({
        intent: { queuedIn, session: actor.key, line: { _tag: 'Task', key: move.key } },
        child: { _tag: 'Task' }, restore: 'Restore',
      })
      continue
    }
    // A removed proposal review loses its task: the intent names that task so a restart can
    // recover whichever review the append left behind.
    if (move.line === 'Proposal' && move.from === 'Reviewing' && move.move === 'remove') {
      const proposal = project.proposals.get(move.key)
      const phase = proposal?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') continue
      const taskKey = proposal?.subject._tag === 'Contract' ? proposal.subject.parent
        : proposal?.subject._tag === 'Fix' ? proposal.subject.task : undefined
      if (!taskKey) continue
      const { queuedIn, actor } = phase.assignment
      add({
        intent: { queuedIn, session: actor.key, line: { _tag: 'Task', key: taskKey } },
        child: { _tag: 'Proposal', key: move.key }, restore: 'Keep',
      })
    }
  }
  return [...stops.values()]
}

export const newStaffSession = () => StaffSessionKey.make('session:' + newKey())

// One relative path and one decoder for a launch's run record: the reconciler and the page's
// stop watcher read a run through the same schema.
export const projectRunArea = (_dir: string, name: ProjectName): Of<typeof FilePath> =>
  FilePath.make(runAreaRelative(name))

const decodeRun = (file: string): Of<typeof Run> => decode(JSON.parse(readFileSync(file, 'utf8')))

export const readProjectRun = (
  dir: string, name: ProjectName, run: string,
): Of<typeof Run> => decodeRun(join(runArea(dir, name), run + '.json'))

export const projectRuns = (
  dir: string, journal: Journal,
  env: Readonly<Record<string, string | undefined>> | undefined,
  refusals: Readonly<{
    notStopped: (address: Extract<Of<typeof EngineRunner>, { _tag: 'Thread' }>) => Of<typeof Rationale>
    unrecorded: (address: Extract<Of<typeof EngineRunner>, { _tag: 'Thread' }>) => Of<typeof Rationale>
  }> | undefined,
  withBrief: (prompt: string, staff: Pick<Staff, 'brief'>) => string,
) => {
  const envVars = env ?? process.env
  const name = nameOfDatabase(journal.database)
  const area = runArea(dir, name)
  const file = (key: string) => join(area, key + '.json')
  const context = { dir: pathToFileURL(dir), area: pathToFileURL(area) } as const
  const named = (key: string) => Name.make(key)
  // The project's runner is the latest host session that recorded an address. Before
  // activation there is none, so the command's own runner is the same B70 pick; with neither,
  // a start is refused rather than guessed.
  const picked = Effect.runSync(Effect.result(currentRunner(envVars)))
  const fallbackRunner: Of<typeof EngineRunner> | null = Result.isSuccess(picked) ? picked.success : null
  const hostRunner = (project: Project): Of<typeof EngineRunner> => {
    const staff = staffOf(project, hostRole(project).key)
    const recorded = [...project.sessions.values()]
      .flatMap((session) => session.staff === staff?.key &&
        (session._tag === 'Live' || session._tag === 'Paused') ? [session] : [])
      .sort((left, right) => Number(right.startedIn) - Number(left.startedIn))[0]
    if (recorded !== undefined) return recorded.address
    if (fallbackRunner !== null) return fallbackRunner
    throw new Error('The project has no host session address. Start the host session first.')
  }
  const sameRunner = (left: Of<typeof EngineRunner>, right: Of<typeof EngineRunner>) =>
    left._tag === right._tag && runnerId(left) === runnerId(right)
  const addressOf = (
    runner: Of<typeof EngineRunner>, key: Of<typeof Name>, recorded: Of<typeof EngineRunner> | null,
  ): Of<typeof EngineRunner> | null => {
    if (runner._tag === 'Pane')
      return runners.Pane(runner, context).address(key, recorded?._tag === 'Pane' ? recorded : null)
    return runners.Thread(runner, context).address(key, recorded?._tag === 'Thread' ? recorded : null)
  }
  const observeOf = (
    runner: Of<typeof EngineRunner>, key: Of<typeof Name>, address: Of<typeof EngineRunner> | null,
    session: StaffSession | undefined, project: Project | undefined,
    events: readonly StoredEvent[] | undefined, ended: 'Ended' | undefined,
  ): 'Running' | 'Unknown' | 'Paused' | 'Ended' => {
    if (runner._tag === 'Pane') {
      // The host's own run has no bootstrap pane; `session start` recorded the pane the
      // person already runs in. Observe that pane, not the private bootstrap socket.
      const host = readCurrentHost(fileURLToPath(context.dir), name)
      if (host?.key === 'session:' + key && host.address._tag === 'Pane' && session?._tag === 'Live') {
        const observed = paneObserved(host.address.id)
        return observed === 'live' ? 'Running' : observed === 'ended' ? 'Ended' : 'Unknown'
      }
      return runners.Pane(runner, context).observe(key, address?._tag === 'Pane' ? address : null,
        session, project, events, ended)
    }
    return runners.Thread(runner, context).observe(key, address?._tag === 'Thread' ? address : null,
      session, project, events, ended)
  }
  const stopOf = (
    runner: Of<typeof EngineRunner>, key: Of<typeof Name>, address: Of<typeof EngineRunner> | null,
  ): void => {
    if (runner._tag === 'Pane')
      runners.Pane(runner, context).stop(key, address?._tag === 'Pane' ? address : null)
    else runners.Thread(runner, context).stop(key, address?._tag === 'Thread' ? address : null)
  }
  // The address a run occupies. A review child carries its own thread/pane under the
  // parent session's recorded environment; a staff run is its session's live address.
  const runAddress = (project: Project, key: string, run: Of<typeof Run>): Of<typeof EngineRunner> | null => {
    const session = project.sessions.get(run.session.key)
    const recorded = session?._tag === 'Live' || session?._tag === 'Paused' ? session.address : null
    if (run._tag !== 'Review' && recorded !== null) return recorded
    return addressOf(hostRunner(project), named(key), recorded)
  }
  const runRunner = (project: Project, run: Of<typeof Run>, address: Of<typeof EngineRunner> | null) => {
    const session = project.sessions.get(run.session.key)
    return address ?? (session?._tag === 'Live' || session?._tag === 'Paused' ? session.address : hostRunner(project))
  }
  const runObservation = (project: Project, key: string, run: Of<typeof Run>) => {
    const address = runAddress(project, key, run)
    const runner = runRunner(project, run, address)
    return observeOf(runner, named(key), address, project.sessions.get(run.session.key), project, [], undefined)
  }
  // Retiring a record never touches a thread: T3 Code keeps its history, and only a pane has
  // a process to stop. A record can outlive its process, so a stale one never aborts a poll.
  const retire = (runner: Of<typeof EngineRunner>, key: string) => {
    if (runner._tag === 'Pane') stopOf(runner, named(key), runner)
    runnerFor(runner, context).cleanup(named(key))
    if (existsSync(file(key))) unlinkSync(file(key))
  }
  // Stop intents live beside the run records, not inside them: an interrupted acceptance
  // writes one before it stops anything, and a restart reads it even when the run area is
  // unwritable.
  const stops = stopArea(dir, name)
  const stopFile = (key: string) => join(stops, 'stop-' + key + '.json')
  const read = (key: string) => decodeRun(file(key))
  const stopKeys = () => existsSync(stops)
    ? readdirSync(stops).flatMap((name) => /^stop-([a-f0-9]{32})\.json$/u.exec(name)?.[1] ?? [])
    : []
  const readStop = (key: string) => decodeStop(JSON.parse(readFileSync(stopFile(key), 'utf8')))
  // The intent is written whole and renamed into place: a process that dies mid-write leaves
  // no half intent for the restart to misread.
  const writeStop = (key: string, item: StoppedReview) => {
    mkdirSync(stops, { mode: 0o700, recursive: true })
    const pending = stopFile(key) + '.tmp'
    writeFileSync(pending, JSON.stringify(encodeStop({
      session: { _tag: 'Session', key: item.session }, queuedIn: item.queuedIn, line: item.line })),
    { mode: 0o600 })
    renameSync(pending, stopFile(key))
  }
  // A leftover intent is safe: reconciliation clears it once its assignment has a live child.
  const clearStop = (key: string) => {
    try {
      if (existsSync(stopFile(key))) unlinkSync(stopFile(key))
    } catch {}
  }
  const launch = (
    runner: Of<typeof EngineRunner>, key: string,
    record: Omit<Extract<Of<typeof Run>, { _tag: 'Staff' }>, 'verifier'> |
      Omit<Extract<Of<typeof Run>, { _tag: 'Review' }>, 'verifier'>,
    staff: Staff, prompt: string, nonce?: Of<typeof LaunchNonce>,
  ) => {
    const token = 'run.' + key + '.' + randomBytes(32).toString('hex')
    const verifier = LaunchVerifier.make(digest(token))
    mkdirSync(area, { mode: 0o700, recursive: true })
    // Leave the intent for reconciliation if the process starts without a committed assignment.
    writeFileSync(file(key), JSON.stringify(encode({ ...record, verifier })), { flag: 'wx', mode: 0o600 })
    return runnerFor(runner, context).spawn({
      key: Name.make(key), staff, prompt: LaunchText.make(prompt),
      token: Schema.decodeUnknownSync(ProjectCredential)(token),
      session: StaffSessionKey.make('session:' + key), nonce, project: journal.directory,
    })
  }
  const keys = () => existsSync(area)
    ? readdirSync(area).flatMap((name) => /^([a-f0-9]{32})\.json$/u.exec(name)?.[1] ?? [])
    : []
  // A child the probe cannot classify may still serve the assignment. It is running for the
  // purpose of not starting a duplicate, but only a live observation may clear an intent.
  const reviewIsRunning = (project: Project, proposal: Of<typeof ProposalKey>, queuedIn: Of<typeof EventNumber>) => keys().some((key) => {
    const run = read(key)
    return run._tag === 'Review' && run.line._tag === 'Proposal' && run.line.key === proposal &&
      run.queuedIn === queuedIn && runObservation(project, key, run) !== 'Ended'
  })
  const taskReviewIsRunning = (project: Project, queuedIn: Of<typeof EventNumber>, session: Of<typeof StaffSessionKey>) =>
    keys().some((key) => {
      const run = read(key)
      return run._tag === 'Review' && run.line._tag === 'Task' && run.queuedIn === queuedIn &&
        run.session.key === session && runObservation(project, key, run) !== 'Ended'
    })
  const reviewIsLive = (project: Project, proposal: Of<typeof ProposalKey>, queuedIn: Of<typeof EventNumber>) => keys().some((key) => {
    const run = read(key)
    return run._tag === 'Review' && run.line._tag === 'Proposal' && run.line.key === proposal &&
      run.queuedIn === queuedIn && runObservation(project, key, run) === 'Running'
  })
  const taskReviewIsLive = (project: Project, queuedIn: Of<typeof EventNumber>, session: Of<typeof StaffSessionKey>) =>
    keys().some((key) => {
      const run = read(key)
      return run._tag === 'Review' && run.line._tag === 'Task' && run.queuedIn === queuedIn &&
        run.session.key === session && runObservation(project, key, run) === 'Running'
    })
  const reconcile = (project: Project) => Effect.gen(function* () {
    // Stopping an orphan is best effort: one ended record that cannot be removed must not
    // abort the durable stop-intent recovery below; the next poll retries it.
    for (const key of keys()) {
      yield* Effect.catch(perform(() => {
        const run = read(key)
        const session = project.sessions.get(run.session.key)
        const held = session && session._tag !== 'Ended' && (run._tag === 'Staff' || assigned(project, run))
        const address = runAddress(project, key, run)
        const runner = runRunner(project, run, address)
        // A thread's materials stay until the session's own observation records Ended. A pane
        // is retired as soon as it ends.
        if (held && (runner._tag === 'Thread' ||
            observeOf(runner, named(key), address, project.sessions.get(run.session.key), project, [], undefined) !== 'Ended')) return
        retire(runner, key)
      }), () => Effect.void)
    }
    // A stop intent outlives the process that wrote it. Where the stop landed but its append
    // did not, the assignment lost its child: give the same assignment a fresh child so no
    // review stays Assigned under a dead credential. A drop or take-as-is intent names the
    // raised task whose pending fix review was stopped, so recover that proposal review too.
    for (const key of stopKeys()) {
      const read = yield* Effect.result(perform(() => readStop(key)))
      if (Result.isFailure(read)) continue
      const intent = read.success
      const latest = yield* readOpenProject(journal)
      const session = latest.sessions.get(intent.session.key)
      const head = reviewCohort(latest, intent.line.key)[0]?.key ?? intent.line.key
      const phase = latest.tasks.get(head)?.phase
      const taskHeld = phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
        phase.assignment.actor.key === intent.session.key && phase.assignment.queuedIn === intent.queuedIn
      const proposal = taskHeld ? undefined : pendingFix(latest, head) ?? pendingContract(latest, head)
      const proposalPhase = proposal?.phase
      const proposalHeld = proposalPhase?._tag === 'Reviewing' && proposalPhase.assignment._tag === 'Assigned' &&
        proposalPhase.assignment.actor.key === intent.session.key &&
        proposalPhase.assignment.queuedIn === intent.queuedIn
      // A live child already serves this intent: clear it instead of starting a second one.
      // An unreadable child may still serve it, so keep the intent for the next poll rather
      // than starting a duplicate or clearing the only record that can restore it.
      if (yield* perform(() => taskReviewIsRunning(latest, intent.queuedIn, intent.session.key) ||
          (proposalHeld && proposal !== undefined && reviewIsRunning(latest, proposal.key, intent.queuedIn)))) {
        if (yield* perform(() => taskReviewIsLive(latest, intent.queuedIn, intent.session.key) ||
            (proposalHeld && proposal !== undefined && reviewIsLive(latest, proposal.key, intent.queuedIn))))
          yield* perform(() => clearStop(key))
        continue
      }
      // The assignment is gone (the append landed or another flow released it): nothing to
      // recover. A paused session keeps its work, so its intent waits for a live session.
      if (!taskHeld && !proposalHeld) {
        yield* perform(() => clearStop(key))
        continue
      }
      if (session?._tag !== 'Live') continue
      const assigned = staffOfSession(latest, session)
      if (!assigned) continue
      const fresh = taskHeld
        ? child(latest, session, assigned, { _tag: 'Task', key: head }, intent.queuedIn)
        : proposalHeld && proposal !== undefined
          ? child(latest, session, assigned, { _tag: 'Proposal', key: proposal.key }, intent.queuedIn)
          : undefined
      if (fresh === undefined) continue
      const replaced = yield* Effect.result(fresh)
      if (Result.isSuccess(replaced)) yield* perform(() => clearStop(key))
    }
  })
  const roleOfLine = (project: Project, line: Extract<Of<typeof Run>, { _tag: 'Review' }>['line']): Of<typeof RoleKey> => {
    if (line._tag === 'Proposal') return hostRole(project).key
    const task = project.tasks.get(line.key)
    if (!task) throw new Error('The assigned review task is not in the project.')
    return taskReviewer(task)
  }
  const child = (project: Project, session: Extract<AuthenticatedActor, { _tag: 'Staff' }>['session'], staff: Staff,
    line: Extract<Of<typeof Run>, { _tag: 'Review' }>['line'], queuedIn: Of<typeof EventNumber>) => perform(() => {
    const launchStaff = staffForRole(staff, roleOfLine(project, line))
    launch(session.address, newKey(), { _tag: 'Review', session: { _tag: 'Session', key: session.key }, line, queuedIn },
      launchStaff, withBrief(guideText('pointer/ReviewWait'), launchStaff))
  })
  // The exact child one planned stop may take: a task review's one group child, or the one
  // proposal review bound to its own line. A record whose pane already ended is re-stopped
  // harmlessly, so a stale record never holds a stale credential.
  const stopRuns = (reviewStop: ReviewStop) => keys().filter((key) => {
    const run = read(key)
    return run._tag === 'Review' && run.queuedIn === reviewStop.intent.queuedIn &&
      run.session.key === reviewStop.intent.session &&
      (reviewStop.child._tag === 'Proposal'
        ? run.line._tag === 'Proposal' && run.line.key === reviewStop.child.key
        : run.line._tag === 'Task')
  })
  const stopReview = (project: Project, reviewStop: ReviewStop) => {
    for (const key of stopRuns(reviewStop)) {
      const run = read(key)
      const address = runAddress(project, key, run)
      retire(runRunner(project, run, address), key)
    }
  }
  // A child the probe reads as live already serves the stopped assignment, so its intent can
  // be cleared. An unreadable child keeps the intent for reconciliation: the probe cannot
  // prove a serving child, and clearing it would drop the only path to a replacement.
  const stopIsRunning = (project: Project, reviewStop: ReviewStop) =>
    stopRuns(reviewStop).some((key) => runObservation(project, key, read(key)) === 'Running')
  // A confirmed stop whose append failed leaves the review assigned with no child to report
  // it. Give the same assignment a fresh child: no member stays Assigned under a dead credential.
  const relaunch = (project: Project, stopped: StoppedReview) =>
    Effect.gen(function* () {
      const session = project.sessions.get(stopped.session)
      if (session?._tag !== 'Live') return
      const assigned = staffOfSession(project, session)
      if (!assigned) return
      const head = reviewCohort(project, stopped.line.key)[0]?.key ?? stopped.line.key
      const phase = project.tasks.get(head)?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned' ||
          phase.assignment.queuedIn !== stopped.queuedIn) return
      yield* child(project, session, assigned, { _tag: 'Task', key: head }, stopped.queuedIn)
    })
  const reviews: Reviews = {
    reconcile: (project) => Effect.gen(function* () {
      yield* reconcile(project)
      let read = project.read
      for (const proposal of project.proposals.values()) {
        const { phase } = proposal
        if ((proposal.subject._tag !== 'Fix' && proposal.subject._tag !== 'Contract') ||
            phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') continue
        const { queuedIn } = phase.assignment
        const taskKey = proposal.subject._tag === 'Fix' ? proposal.subject.task : proposal.subject.parent
        const task = project.tasks.get(taskKey)
        if (task && (task.phase._tag === 'Dropped' || task.phase._tag === 'Done')) {
          const removed = yield* recordObserved(journal, { _tag: 'Human' }, ReadPosition.make(Number(task.changedIn)), {
            line: 'Proposal', from: 'Reviewing', key: proposal.key, move: 'remove', input: {},
          })
          read = removed.state.read
          continue
        }
        if (yield* perform(() => reviewIsRunning(project, proposal.key, queuedIn))) continue
        const released = yield* recordObserved(journal, { _tag: 'Human' }, read, {
          line: 'Proposal', from: 'Reviewing', key: proposal.key, move: 'release', input: { _tag: 'ReviewStopped', queuedIn },
        })
        read = released.state.read
      }
      // A committed task-review assignment outlives a crash only if its child does. `work
      // wait` dispatches a Waiting review, so an Assigned review with no live child is
      // stranded: give a live assignment its one fresh child (the durable launch), and
      // release an assignment whose session ended so the dispatcher can reopen it. A group is
      // one review, so the cohort's oldest member is the one a replacement is bound to.
      const cohorts = new Set<string>()
      for (const task of project.tasks.values()) {
        const phase = task.phase
        if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') continue
        const { queuedIn, actor } = phase.assignment
        const id = String(queuedIn) + '\0' + actor.key
        if (cohorts.has(id)) continue
        cohorts.add(id)
        const cohort = reviewCohort(project, task.key)
        if (!cohort.length) continue
        if (yield* perform(() => taskReviewIsRunning(project, queuedIn, actor.key))) continue
        const session = project.sessions.get(actor.key)
        const assigned = session && staffOfSession(project, session)
        if (session?._tag === 'Live' && assigned) {
          yield* child(project, session, assigned, { _tag: 'Task', key: cohort[0]!.key }, queuedIn)
          continue
        }
        // Only an ended session may return its assignment to Waiting; a paused or starting
        // session keeps its work for the next poll.
        if (session?._tag !== 'Ended') continue
        for (const member of cohort) {
          const released = yield* Effect.result(recordObserved(journal, { _tag: 'Human' }, read, {
            line: 'Task', key: member.key, from: 'Reviewing', move: 'release', input: { session: actor.key },
          }))
          if (Result.isSuccess(released)) read = released.success.state.read
        }
      }
    }),
    open: (proposal, session, staff, review) => Effect.flatMap(readOpenProject(journal), (project) =>
      child(project, session, staff, { _tag: 'Proposal', key: proposal.key }, review)),
  }
  const withCheck = (committed: Committed, check: Committed): Committed => ({
    event: committed.event,
    following: [...committed.following, check.event, ...check.following],
    state: check.state,
  })
  const watchLive = (session: LiveSession): 'Done' | 'Unavailable' =>
    runnerFor(session.address, context).watch(named(suffix(session.key)), session.address)
  const answerLive = (session: LiveSession): 'Done' | 'Unavailable' =>
    runnerFor(session.address, context).answer(named(suffix(session.key)), session.address)
  const sessions: Sessions = {
    reconcile,
    launch: (staff, key) => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      const runner = yield* perform(() => hostRunner(project))
      const nonce = LaunchNonce.make(randomBytes(32).toString('hex'))
      const prompt = runner._tag === 'Pane' ? guideText('pointer/SessionAck', { session: key })
        : guideText('pointer/ActiveWait')
      const address = yield* perform(() => launch(runner, suffix(key),
        { _tag: 'Staff', session: { _tag: 'Session', key }, proof: digest(nonce) }, staff,
        withBrief(prompt, staff), nonce))
      // A pane's own process must prove the launch with its nonce (`work session ack`); only
      // a thread's id comes back synchronously and can be acknowledged here.
      return address._tag === 'Thread' ? address : null
    }),
    stop: (session) => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      const key = suffix(session.key)
      const runner = session._tag === 'Live' || session._tag === 'Paused' ? session.address
        : yield* perform(() => hostRunner(project))
      const address = session._tag === 'Live' || session._tag === 'Paused' ? session.address : null
      yield* perform(() => stopOf(runner, named(key), address))
      for (const child of keys())
        if (child !== key && read(child).session.key === session.key) yield* perform(() => retire(runner, child))
    }),
    observe: (session, ended) => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      const key = suffix(session.key)
      const address = session._tag === 'Live' || session._tag === 'Paused' ? session.address : null
      const runner = address ?? (yield* perform(() => hostRunner(project)))
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      return yield* perform(() => observeOf(runner, named(key), address, session, project, events, ended))
    }),
    child: (session, staff, key, assignment) => assignment._tag === 'Review'
      ? Effect.flatMap(readOpenProject(journal), (project) =>
        child(project, session, staff, { _tag: 'Task', key }, assignment.queuedIn))
      : Effect.fail(refuse('Unavailable', Rationale.make('Use the assigned staff session to begin task work.'))),
    watch: (session) => perform(() => watchLive(session)),
    answer: (session) => perform(() => answerLive(session)),
  }
  // The onboarding command already runs at the observed address (the host's own pane or
  // thread): resolving the address proves Started, and the runner's watch proves Watched only
  // when it can read that pane or thread.
  const openingProbe = (): Effect.Effect<readonly Of<typeof StaffCheck>[], Refusal> => Effect.gen(function* () {
    const address = yield* currentRunner(envVars)
    const checks: Of<typeof StaffCheck>[] = [{ _tag: 'Started' }]
    let watched: 'Done' | 'Unavailable' = 'Unavailable'
    try {
      watched = runnerFor(address, context).watch(Name.make('opening'), address)
    } catch {}
    if (watched === 'Done') checks.push({ _tag: 'Watched' })
    return checks
  })
  const trialProbe = (staff: Omit<Staff, 'checks'>, project: Project): readonly Of<typeof StaffCheck>[] => {
    const key = newKey()
    const nameKey = Name.make(key)
    const trialSessionKey = StaffSessionKey.make('session:' + key)
    const passed = new Set<Of<typeof StaffCheck>['_tag']>()
    const operations = (() => {
      try {
        return runnerFor(hostRunner(project), context)
      } catch {
        return null
      }
    })()
    if (operations === null) return []
    let address: Of<typeof EngineRunner> | null = null
    let threadId: string | undefined
    const startedAt = Date.now()
    const waitFor = (test: () => boolean, attempts = 50) => {
      for (let index = 0; index < attempts; index += 1) {
        try {
          if (test()) return true
        } catch {}
        Bun.sleepSync(20)
      }
      return false
    }
    let threadFailure: Error | null = null
    try {
      const token = Schema.decodeUnknownSync(ProjectCredential)(
        'run.' + key + '.' + randomBytes(32).toString('hex'))
      const prompt = LaunchText.make(withBrief(
        'Aristoteles staff trial. Reply to a message with the marker it names. When asked to stop, reply stopped and stop.',
        staff))
      // A thread launch writes its private launch file under the run area, which may not
      // exist yet on a fresh project. A trial writes no run record beside it.
      mkdirSync(area, { mode: 0o700, recursive: true })
      const spawned = operations.spawn({
        key: nameKey,
        staff,
        prompt,
        token,
        session: trialSessionKey,
        nonce: undefined,
        project: journal.directory,
      })
      address = spawned
      threadId = spawned._tag === 'Thread' ? String(spawned.thread) : undefined
      if (waitFor(() => {
        const observed = operations.observe(nameKey, spawned, undefined, undefined, undefined, undefined)
        return observed === 'Running' || observed === 'Paused'
      })) passed.add('Started')
      const watched = waitFor(() => operations.watch(nameKey, spawned) === 'Done')
      if (watched) passed.add('Watched')
      if (watched) {
        try {
          if (operations.answer(nameKey, spawned) === 'Done') passed.add('Answered')
        } catch {}
      }
      let stopped = false
      try {
        stopped = operations.stopRequest(nameKey, spawned) === 'Done'
      } catch {}
      if (stopped) passed.add('Stopped')
      if (spawned._tag === 'Thread') {
        const settled = waitFor(() =>
          operations.observe(nameKey, spawned, undefined, undefined, undefined, 'Ended') === 'Ended', 100)
        if (!settled)
          threadFailure = new Error(
            `The staff trial T3 thread ${threadId ?? String(spawned.thread)} did not settle after the stop request.`)
      }
      if (threadFailure === null) {
        try {
          const trialSession = {
            _tag: 'Live',
            key: trialSessionKey,
            staff: staff.key,
            staffedIn: EventNumber.make(0),
            startedIn: EventNumber.make(0),
            changedIn: EventNumber.make(0),
            address: spawned,
          } as const
          const usage = readSessionUsage(trialSession, staff, dir, { env: envVars, since: startedAt, until: Date.now() })
          if (usage._tag === 'Reported') passed.add('Metered')
        } catch {}
      }
    } catch (error) {
      if (threadId !== undefined && threadFailure === null)
        threadFailure = new Error(`The staff trial T3 thread ${threadId} could not complete: ${
          error instanceof Error && error.message !== '' ? error.message : 'the trial failed.'}`)
    } finally {
      if (address !== null) {
        try {
          operations.stop(nameKey, address)
        } catch {}
      }
      try {
        operations.cleanup(nameKey)
      } catch {}
    }
    if (threadFailure !== null) throw threadFailure
    const order: readonly Of<typeof StaffCheck>[] = [
      { _tag: 'Started' }, { _tag: 'Answered' }, { _tag: 'Watched' }, { _tag: 'Stopped' }, { _tag: 'Metered' },
    ]
    return order.filter(({ _tag }) => passed.has(_tag))
  }
  return {
    // The pasted AI reserves itself as the host in the address it already runs in. There is no
    // second host launch: the session is journaled, acknowledged with this address, and its run
    // token authenticates as Host for a staff that serves the Host role.
    startCurrent: (staff: Staff, key: Of<typeof StaffSessionKey>, address: Of<typeof EngineRunner>) =>
      Effect.scoped(Effect.gen(function* () {
        yield* projectLock(dir, name)
        const project = yield* readOpenProject(journal)
        const reserved = yield* reserveSession(journal, project, key, staff, staffedIn(project))
        const acked = yield* acknowledgeSession(journal, reserved.state, key, address)
        let state = acked.state
        const started = yield* Effect.result(recordStaffCheck(journal, state, key, { _tag: 'Started' }))
        if (Result.isSuccess(started) && started.success) state = started.success.state
        const live = state.sessions.get(key)
        if (live?._tag === 'Live') {
          const checks = yield* Effect.result(recordSessionChecks(
            journal, state, key, sessions.watch, sessions.answer))
          if (Result.isSuccess(checks) && checks.success) state = checks.success.state
        }
        const token = 'run.' + suffix(key) + '.' + randomBytes(32).toString('hex')
        const verifier = LaunchVerifier.make(digest(token))
        try {
          mkdirSync(area, { mode: 0o700, recursive: true })
          writeFileSync(file(suffix(key)), JSON.stringify(encode({
            _tag: 'Staff', session: { _tag: 'Session', key }, verifier, proof: verifier,
          })), { flag: 'wx', mode: 0o600 })
          writeFileSync(currentHost(dir, name), JSON.stringify({ key, address }), { mode: 0o600 })
        } catch (error) { throw error }
        return { token: Schema.decodeUnknownSync(ProjectCredential)(token), state, key }
      })),
    sessions: staffSessionOperations(dir, journal, sessions, launchNextReview(dir, journal, reviews),
      (session, project, startedAt) => {
        const staff = staffOfSession(project, session)
        return staff ? readSessionUsage(session, staff, dir, {
          since: startedAt, until: Date.now(), env: envVars,
        }) : { _tag: 'NotReported' }
      }, refusals),
    review: launchNextReview(dir, journal, reviews),
    staffProbe: {
      opening: openingProbe,
      trial: (staff: Omit<Staff, 'checks'>, project: Project): Effect.Effect<readonly Of<typeof StaffCheck>[], Refusal> =>
        Effect.try({
          try: () => trialProbe(staff, project),
          catch: (error) => refuse('Unavailable', Rationale.make(
            error instanceof Error && error.message !== '' ? error.message
              : 'The staff trial could not be ended.')),
        }),
    },
    commitSubmission: ((_request, _actor, commit, preview) => Effect.scoped(Effect.gen(function* () {
      // Every submission validates its exact moves under the lock before any side effect. The
      // preview is the append the commit folds, so a refused move stops nothing and a direct or
      // relayed submission is read alike (C3/C4).
      yield* projectLock(dir, name)
      const project = yield* readOpenProject(journal)
      const planned = yield* preview
      // A removal with no child record to stop needs no intent: nothing holds the review. A
      // release keeps its intent either way, as the superseded assignment stays in the queue.
      const stops = yield* perform(() => plannedStops(project, planned)
        .filter((stop) => stop.restore === 'Restore' || stopRuns(stop).length > 0))
      if (!stops.length) return yield* commit
      // The intent is durable before any process stops. An interruption between the stop and
      // the append leaves the engine the assignment to recover on its next start.
      const intents = stops.map((stop) => ({ stop, key: newKey() }))
      yield* perform(() => {
        for (const { stop, key } of intents) writeStop(key, stop.intent)
      })
      const stopped: ReviewStop[] = []
      const stopping = yield* Effect.result(Effect.gen(function* () {
        for (const stop of stops) {
          yield* perform(() => stopReview(project, stop))
          stopped.push(stop)
        }
      }))
      // Clear each intent once its assignment has a live child again; a failed restore keeps
      // the intent for the restart reconciler. A released task review gets its child back now;
      // a removed proposal review waits for the restart, since its raise is gone with the task.
      const restore = Effect.gen(function* () {
        const after = yield* readOpenProject(journal)
        for (const stop of stopped) {
          if (stop.restore === 'Keep') continue
          yield* Effect.catch(relaunch(after, stop.intent), () => Effect.void)
        }
        for (const { stop, key } of intents)
          if (yield* perform(() => stopIsRunning(project, stop))) yield* perform(() => clearStop(key))
      })
      if (Result.isFailure(stopping)) {
        yield* Effect.catch(restore, () => Effect.void)
        return yield* Effect.fail(stopping.failure)
      }
      const committed = yield* Effect.result(commit)
      if (Result.isSuccess(committed)) {
        yield* perform(() => { for (const { key } of intents) clearStop(key) })
        return committed.success
      }
      yield* Effect.catch(restore, () => Effect.void)
      return yield* Effect.fail(committed.failure)
    }))) satisfies typeof CommitSubmission.Service,
    acknowledge: (key: Of<typeof StaffSessionKey>, nonce: Of<typeof LaunchNonce>) => Effect.scoped(Effect.gen(function* () {
      yield* projectLock(dir, name)
      const project = yield* readOpenProject(journal)
      const starting = project.sessions.get(key)
      if (starting?._tag !== 'Starting') return yield* Effect.fail(retired())
      const pane = yield* Effect.mapError(perform(() => {
        const run = read(suffix(key))
        if (run._tag !== 'Staff' || run.session.key !== key ||
            !timingSafeEqual(Buffer.from(digest(nonce), 'hex'), Buffer.from(run.proof, 'hex'))) return null
        return bootstrapPane(dir, suffix(key))
      }), retired)
      if (!pane) return yield* Effect.fail(retired())
      const acked = yield* acknowledgeSession(journal, project, key, { _tag: 'Pane', id: Address.Pane.make(pane.pane) })
      const started = yield* Effect.result(recordStaffCheck(journal, acked.state, key, { _tag: 'Started' }))
      return Result.isSuccess(started) && started.success ? withCheck(acked, started.success) : acked
    })),
    authenticate: (token: Of<typeof ProjectCredential>): Effect.Effect<AuthenticatedActor, Refusal> => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      const binding = boundHostSession(project)
      if (Schema.is(HostCredential)(token) && binding) {
        const credentials = hostSessionCredentials(dir, journal, liveProjectBootstrap(dir), envVars)
        return yield* credentials.authenticate(binding.key, token)
      }
      const key = /^run\.([a-f0-9]{32})\.[a-f0-9]{64}$/u.exec(token)?.[1]
      if (!key) return yield* Effect.fail(retired())
      const run = yield* Effect.mapError(perform(() => read(key)), retired)
      const address = yield* Effect.result(currentRunner(envVars))
      const hostMarker = readCurrentHost(dir, name)
      const markedRun = hostMarker?.key === 'session:' + key && Schema.is(EngineRunner)(hostMarker.address) &&
        Result.isSuccess(address) && sameRunner(hostMarker.address, address.success)
      const markedHost = hostMarker?.key === run.session.key
      const runner = yield* perform(() => hostRunner(project))
      const session = project.sessions.get(run.session.key)
      const recorded = session?._tag === 'Live' || session?._tag === 'Paused' ? session.address : null
      const runAddress = run._tag === 'Review' ? addressOf(runner, named(key), recorded)
        : recorded ?? addressOf(runner, named(key), null)
      const own = Result.isSuccess(address) ? address.success : null
      // A pane run is proved by its live pane, as before. A thread run also matches the
      // thread id of the process that presents the token; a page server relaying a token has
      // no thread of its own, so the token and the live session are the proof.
      const identity = runAddress === null ? false
        : runAddress._tag === 'Pane' ? observeBootstrap(dir, suffix(run.session.key)) === 'live'
          : own === null || own._tag === 'Thread' && sameRunner(runAddress, own)
      // A pane session is live only while its process is; a thread's session is its journal
      // record, so the thread does not need a second liveness probe here.
      const parentLive = markedHost || runAddress?._tag === 'Thread' ||
        observeBootstrap(dir, suffix(run.session.key)) === 'live'
      if (!timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(run.verifier, 'hex')) ||
          (!markedRun && (!identity || !parentLive)))
        return yield* Effect.fail(retired())
      const actor = current(project, run, markedRun)
      return actor ?? (yield* Effect.fail(retired()))
    }),
  }
}
