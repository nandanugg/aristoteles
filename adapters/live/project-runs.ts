import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { recordObserved, type AuthenticatedActor, type CommitSubmission } from '../../core/actions/project.ts'
import { acknowledgeSession, readOpenProject } from '../../core/actions/staff-session.ts'
import {
  EventNumber, FilePath, HostCredential, LaunchNonce, LaunchVerifier, acceptedContract, boundHostSession, PaneAddress, ProjectCredential, ProposalKey, Rationale, ReadPosition, reviewOutcome, StaffSessionKey, TaskKey, VersionNumber,
  activeWork, pendingFix, taskMembership, takeAsIsEligibility, refuse, type Of, type Project, type Refusal, type Staff, type StoredEvent, type Submission,
} from '../../core/schema/project.ts'
import { dbPath, digest, projectLock, removeProjectSession } from '../../core/services/project.ts'
import type { Journal } from '../../core/services/project.ts'
import type { Acceptance } from '../../core/state/guidance-changes.ts'
import { reviewCohort } from '../../core/state/host-review.ts'
import { checkSender } from '../../core/state/task-tree.ts'
import { liveProjectBootstrap } from './activation.ts'
import { hostSessionCredentials } from './host-session.ts'
import { bootstrapPane, observeBootstrap, spawnProjectRun, stopBootstrap } from './bootstrap.ts'
import { launchNextReview, type Reviews } from './proposal.ts'
import { staffSessionOperations, type Sessions } from './staff-session.ts'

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
type StoppedReview = Readonly<{
  queuedIn: Of<typeof EventNumber>
  session: Of<typeof StaffSessionKey>
  line: { readonly _tag: 'Task'; readonly key: Of<typeof TaskKey> }
}>
const newKey = () => randomBytes(16).toString('hex')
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
  const phase = (line._tag === 'Proposal' ? project.proposals.get(line.key) : project.tasks.get(line.key))?.phase
  return phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
    phase.assignment.actor.key === run.session.key && phase.assignment.queuedIn === queuedIn
}

const current = (project: Project, run: Of<typeof Run>): AuthenticatedActor | null => {
  const session = project.sessions.get(run.session.key)
  if (session?._tag !== 'Live') return null
  if (run._tag === 'Staff') return { _tag: 'Staff', session }
  if (!assigned(project, run)) return null
  const { line, queuedIn } = run
  const actor = { _tag: 'Review', queuedIn, session } as const
  return line._tag === 'Task' ? { ...actor, line: 'Task', key: line.key } : { ...actor, line: 'Proposal', key: line.key }
}

// What a proposal submission accepts, if it accepts anything a recheck can be judged against.
const acceptanceOf = (project: Project, request: Extract<Submission, { line: 'Proposal' }>): Acceptance | undefined => {
  const proposal = project.proposals.get(request.key)
  const phase = proposal?.phase
  if (!phase) return undefined
  // A contract review's hold accepts the exact reviewed version.
  if (request.move === 'review' && phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' &&
      proposal.value._tag === 'Contract' && proposal.subject._tag === 'Contract' &&
      reviewOutcome(request.input.facts) === 'Holds') {
    const previous = acceptedContract(project, proposal.subject.parent)
    return { _tag: 'Contract', contract: { number: VersionNumber.make((previous?.number ?? 0) + 1), value: proposal.value } }
  }
  // The owner accepts the reviewed direction version.
  if (request.move === 'accept' && phase._tag === 'WaitingForOwner' && proposal.value._tag === 'Direction' &&
      proposal.basis._tag === 'Version' && proposal.basis.version.value._tag === 'Direction')
    return { _tag: 'Direction', direction: proposal.value }
  return undefined
}

export const newStaffSession = () => StaffSessionKey.make('session:' + newKey())

// One relative path and one decoder for a launch's run record: the reconciler and the page's
// stop watcher read a run through the same schema.
const runArea = (dir: string, db: string | undefined, journal: Journal) => {
  const database = dbPath(dir, { ARISTOTELES_DB: db })
  return {
    database,
    relative: FilePath.make(join('.work', 'project-runs', digest(journal.directory.href + '\0' + database))),
  }
}

export const projectRunArea = (dir: string, db: string | undefined, journal: Journal): Of<typeof FilePath> =>
  runArea(dir, db, journal).relative

const decodeRun = (file: string): Of<typeof Run> => decode(JSON.parse(readFileSync(file, 'utf8')))

export const readProjectRun = (
  dir: string, db: string | undefined, journal: Journal, run: string,
): Of<typeof Run> => decodeRun(join(dir, runArea(dir, db, journal).relative, run + '.json'))

export const projectRuns = (dir: string, db: string | undefined, journal: Journal) => {
  const { database, relative } = runArea(dir, db, journal)
  const area = join(dir, relative)
  const file = (key: string) => join(area, key + '.json')
  // Stop intents live beside the run records, not inside them: an interrupted acceptance
  // writes one before it stops anything, and a restart reads it even when the run area is
  // unwritable.
  const stops = join(dir, '.work', 'project-stops', digest(journal.directory.href + '\0' + database))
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
  const launch = (key: string, record: Omit<Extract<Of<typeof Run>, { _tag: 'Staff' }>, 'verifier'> |
    Omit<Extract<Of<typeof Run>, { _tag: 'Review' }>, 'verifier'>, staff: Staff, prompt: string, nonce?: Of<typeof LaunchNonce>) => {
    const token = 'run.' + key + '.' + randomBytes(32).toString('hex')
    const verifier = LaunchVerifier.make(digest(token))
    mkdirSync(area, { mode: 0o700, recursive: true })
    // Leave the intent for reconciliation if the process starts without a committed assignment.
    writeFileSync(file(key), JSON.stringify(encode({ ...record, verifier })), { flag: 'wx', mode: 0o600 })
    spawnProjectRun(dir, key, db, staff, token, prompt, nonce)
  }
  const keys = () => existsSync(area)
    ? readdirSync(area).flatMap((name) => /^([a-f0-9]{32})\.json$/u.exec(name)?.[1] ?? [])
    : []
  // A record can outlive its pane: a crash after the pane ended leaves it for the next poll.
  // Re-stopping an ended pane is a no-op, so a stale record never aborts reconciliation.
  const stop = (key: string) => {
    if (observeBootstrap(dir, key) !== 'ended') {
      stopBootstrap(dir, key)
      if (observeBootstrap(dir, key) !== 'ended') throw new Error('Could not confirm session retirement')
    }
    if (existsSync(file(key))) unlinkSync(file(key))
  }
  const reviewIsRunning = (proposal: Of<typeof ProposalKey>, queuedIn: Of<typeof EventNumber>) => keys().some((key) => {
    const run = read(key)
    return run._tag === 'Review' && run.line._tag === 'Proposal' && run.line.key === proposal &&
      run.queuedIn === queuedIn && observeBootstrap(dir, key) !== 'ended'
  })
  const taskReviewIsRunning = (queuedIn: Of<typeof EventNumber>, session: Of<typeof StaffSessionKey>) =>
    keys().some((key) => {
      const run = read(key)
      return run._tag === 'Review' && run.line._tag === 'Task' && run.queuedIn === queuedIn &&
        run.session.key === session && observeBootstrap(dir, key) !== 'ended'
    })
  const reconcile = (project: Project) => Effect.gen(function* () {
    // Stopping an orphan is best effort: one ended record that cannot be removed must not
    // abort the durable stop-intent recovery below; the next poll retries it.
    for (const key of keys()) {
      yield* Effect.catch(perform(() => {
        const run = read(key)
        const session = project.sessions.get(run.session.key)
        const held = session && session._tag !== 'Ended' && (run._tag === 'Staff' || assigned(project, run))
        if (held && observeBootstrap(dir, key) !== 'ended') return
        stop(key)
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
      const proposal = taskHeld ? undefined : pendingFix(latest, head)
      const proposalPhase = proposal?.phase
      const proposalHeld = proposalPhase?._tag === 'Reviewing' && proposalPhase.assignment._tag === 'Assigned' &&
        proposalPhase.assignment.actor.key === intent.session.key &&
        proposalPhase.assignment.queuedIn === intent.queuedIn
      // A live child already serves this intent: clear it instead of starting a second one.
      if (yield* perform(() => taskReviewIsRunning(intent.queuedIn, intent.session.key) ||
          (proposalHeld && proposal !== undefined && reviewIsRunning(proposal.key, intent.queuedIn)))) {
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
      const fresh = taskHeld
        ? child(session, { _tag: 'Task', key: head }, intent.queuedIn)
        : proposalHeld && proposal !== undefined
          ? child(session, { _tag: 'Proposal', key: proposal.key }, intent.queuedIn)
          : undefined
      if (fresh === undefined) continue
      const replaced = yield* Effect.result(fresh)
      if (Result.isSuccess(replaced)) yield* perform(() => clearStop(key))
    }
  })
  const child = (session: Extract<AuthenticatedActor, { _tag: 'Staff' }>['session'],
    line: Extract<Of<typeof Run>, { _tag: 'Review' }>['line'], queuedIn: Of<typeof EventNumber>) => perform(() => {
    launch(newKey(), { _tag: 'Review', session: { _tag: 'Session', key: session.key }, line, queuedIn }, session.staff,
      'You have a fresh review. Run work wait with the credential in ARISTOTELES_TOKEN and report facts with evidence.')
  })
  // Stop the fresh child bound to one open review. `stop` removes the run record and confirms
  // its process ended; a child with no record cannot act, so nothing is holding the review. A
  // grouped review's one child is bound to the head but carries the group's queuedIn.
  const stopChild = (queuedIn: Of<typeof EventNumber>, session: Of<typeof StaffSessionKey>) => {
    for (const key of keys()) {
      const run = read(key)
      if (run._tag === 'Review' && run.queuedIn === queuedIn && run.session.key === session &&
          observeBootstrap(dir, key) !== 'ended') stop(key)
    }
  }
  // A confirmed stop whose append failed leaves the review assigned with no child to report
  // it. Give the same assignment a fresh child: no member stays Assigned under a dead credential.
  const relaunch = (project: Project, stopped: StoppedReview) =>
    Effect.gen(function* () {
      const session = project.sessions.get(stopped.session)
      if (session?._tag !== 'Live') return
      const head = reviewCohort(project, stopped.line.key)[0]?.key ?? stopped.line.key
      const phase = project.tasks.get(head)?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned' ||
          phase.assignment.queuedIn !== stopped.queuedIn) return
      yield* child(session, { _tag: 'Task', key: head }, stopped.queuedIn)
    })
  // The assigned fresh children an acceptance supersedes. The validated append names each
  // released task, so each planned release identifies the group's one child to stop. A group
  // shares its actor and entry, so one stop ends every member's credential (B19).
  const releaseStops = (project: Project, planned: readonly StoredEvent[]) => {
    const isRelease = (move: StoredEvent): move is Extract<StoredEvent, { line: 'Task'; move: 'release' }> =>
      move.line === 'Task' && move.from === 'Reviewing' && move.move === 'release'
    const stops = new Map<string, StoppedReview>()
    for (const move of planned) {
      if (!isRelease(move)) continue
      const key = move.key as Of<typeof TaskKey>
      const phase = project.tasks.get(key)?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') continue
      const { queuedIn, actor } = phase.assignment
      const id = String(queuedIn) + '\0' + actor.key
      if (!stops.has(id)) stops.set(id, {
        queuedIn, session: actor.key, line: { _tag: 'Task', key },
      })
    }
    return [...stops.values()]
  }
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
            line: 'Proposal', from: 'Reviewing', key: proposal.key, move: 'remove', input: proposal.subject,
          })
          read = removed.state.read
          continue
        }
        if (yield* perform(() => reviewIsRunning(proposal.key, queuedIn))) continue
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
        if (yield* perform(() => taskReviewIsRunning(queuedIn, actor.key))) continue
        const session = project.sessions.get(actor.key)
        if (session?._tag === 'Live') {
          yield* child(session, { _tag: 'Task', key: cohort[0]!.key }, queuedIn)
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
    open: (proposal, session, review) => child(session, { _tag: 'Proposal', key: proposal.key }, review),
  }
  const sessions: Sessions = {
    reconcile,
    launch: (staff, key) => perform(() => {
      const nonce = LaunchNonce.make(randomBytes(32).toString('hex'))
      launch(suffix(key), { _tag: 'Staff', session: { _tag: 'Session', key }, proof: digest(nonce) }, staff,
        `Run work session ack ${key} in this pane to read your introduction. Follow its work wait command with ARISTOTELES_TOKEN.`, nonce)
      return null
    }),
    stop: (session) => perform(() => {
      const key = suffix(session.key)
      for (const child of keys())
        if (child !== key && read(child).session.key === session.key) stop(child)
      stop(key)
      removeProjectSession(dir, journal.directory, session.key)
    }),
    observe: (session) => perform(() => {
      const observation = observeBootstrap(dir, suffix(session.key))
      return observation === 'live' ? 'Running' : observation === 'ended' ? 'Ended' : 'Unknown'
    }),
    child: (session, key, assignment) => assignment._tag === 'Review' ? child(session, { _tag: 'Task', key }, assignment.queuedIn)
      : Effect.fail(refuse('Unavailable', Rationale.make('Use the assigned staff session to begin task work.'))),
  }
  return {
    sessions: staffSessionOperations(dir, journal, sessions, launchNextReview(dir, journal, reviews)),
    review: launchNextReview(dir, journal, reviews),
    commitSubmission: ((request, actor, commit, preview) => Effect.scoped(Effect.gen(function* () {
      // Keep authority-changing submissions out of the review-stop preflight and append.
      yield* projectLock(dir)
      const project = yield* readOpenProject(journal)
      if (request.line === 'Proposal') {
        if (!acceptanceOf(project, request)) return yield* commit
        // Validate the exact move, read and companions first: a refused acceptance stops nothing.
        const planned = yield* preview
        const stops = releaseStops(project, planned)
        // The intent is durable before any process stops. An interruption between the stop and
        // the append leaves the engine the assignment to recover on its next start.
        const intents = stops.map((item) => ({ item, key: newKey() }))
        yield* perform(() => {
          for (const { item, key } of intents) writeStop(key, item)
        })
        const stopped: typeof stops = []
        const stopping = yield* Effect.result(Effect.gen(function* () {
          for (const item of stops) {
            yield* perform(() => { stopChild(item.queuedIn, item.session) })
            stopped.push(item)
          }
        }))
        // Clear each intent once its assignment has a live child again; a failed restore keeps
        // the intent for the restart reconciler.
        const restore = Effect.gen(function* () {
          const after = yield* readOpenProject(journal)
          for (const item of stopped) yield* Effect.catch(relaunch(after, item), () => Effect.void)
          for (const { item, key } of intents)
            if (yield* perform(() => taskReviewIsRunning(item.queuedIn, item.session)))
              yield* perform(() => clearStop(key))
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
      }
      if (request.move !== 'drop' && request.move !== 'takeAsIs') return yield* commit
      const task = project.tasks.get(request.key)
      const phase = task?.phase
      if (activeWork(project) && task && taskMembership(project, task) === 'Current' && phase?._tag === 'Raised' &&
          task.changedIn <= request.read && request.read <= project.read &&
          (request.move === 'drop' ? Result.isSuccess(checkSender(project, task, actor, request.read))
            : takeAsIsEligibility(phase) === 'Allowed')) {
        const proposal = pendingFix(project, task.key)
        const review = proposal?.phase
        if (proposal && proposal.changedIn <= request.read && review?._tag === 'Reviewing' && review.assignment._tag === 'Assigned') {
          const { queuedIn, actor } = review.assignment
          const stopped = keys().filter((key) => {
            const run = read(key)
            return run._tag === 'Review' && run.line._tag === 'Proposal' && run.line.key === proposal.key &&
              run.queuedIn === queuedIn
          })
          if (stopped.length) {
            // Validate the exact move first: a refused drop must not stop the live fix reviewer.
            yield* preview
            // The intent is durable before any process stops, exactly as an acceptance does.
            // A crash between the stop and the append leaves the proposal review reachable on
            // the next reconcile instead of stranded under a dead child.
            const intent = newKey()
            yield* perform(() => writeStop(intent, {
              queuedIn, session: actor.key, line: { _tag: 'Task' as const, key: task.key },
            }))
            const stopping = yield* Effect.result(perform(() => {
              for (const key of stopped) stop(key)
            }))
            if (Result.isFailure(stopping)) return yield* Effect.fail(stopping.failure)
            const committed = yield* Effect.result(commit)
            if (Result.isSuccess(committed)) {
              yield* perform(() => clearStop(intent))
              return committed.success
            }
            // Keep the intent for the restart reconciler: the assignment lost its child.
            return yield* Effect.fail(committed.failure)
          }
        }
      }
      return yield* commit
    }))) satisfies typeof CommitSubmission.Service,
    acknowledge: (key: Of<typeof StaffSessionKey>, nonce: Of<typeof LaunchNonce>) => Effect.scoped(Effect.gen(function* () {
      yield* projectLock(dir)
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
      return yield* acknowledgeSession(journal, project, key, { address: PaneAddress.make(pane.pane) })
    })),
    authenticate: (token: Of<typeof ProjectCredential>): Effect.Effect<AuthenticatedActor, Refusal> => Effect.gen(function* () {
      const project = yield* readOpenProject(journal)
      const binding = boundHostSession(project)
      if (Schema.is(HostCredential)(token) && binding) {
        const credentials = hostSessionCredentials(dir, journal, liveProjectBootstrap(dir, db, journal.directory))
        return yield* credentials.authenticate(binding.key, token)
      }
      const key = /^run\.([a-f0-9]{32})\.[a-f0-9]{64}$/u.exec(token)?.[1]
      if (!key) return yield* Effect.fail(retired())
      const run = yield* Effect.mapError(perform(() => read(key)), retired)
      if (!timingSafeEqual(Buffer.from(digest(token), 'hex'), Buffer.from(run.verifier, 'hex')) ||
          observeBootstrap(dir, key) !== 'live' || observeBootstrap(dir, suffix(run.session.key)) !== 'live')
        return yield* Effect.fail(retired())
      const actor = current(project, run)
      return actor ?? (yield* Effect.fail(retired()))
    }),
  }
}
