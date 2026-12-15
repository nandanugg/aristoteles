import { Effect, Result } from 'effect'
import { checkTaskReview, checkTaskReviewGroup } from '../../core/actions/task-review.ts'
import {
  acknowledgeSession, cancelSession, observeSession, readOpenProject, recordStaffCheck, reportSessionUsage,
  reserveSession, staffAuthority, startChild,
} from '../../core/actions/staff-session.ts'
import { boundHostSession, hostRole,
  Rationale, refuse, sessionMayStart, latestSession, staffByKey, staffOf, staffOfSession, staffedIn, taskRole, taskReviewer, subagentCapacity, activeWork, TokenCount,
  ReadPosition, type EventNumber, type LiveSession, type StaffCheck, type StaffSession, type Of, type Project,
  type Refusal, type Runner, type StaffSessionKey, type Staff, type StaffKey, type TaskKey, type Usage,
} from '../../core/schema/project.ts'
import { staffCheckFacts } from '../../core/derived/project/staff-rows.ts'
import { nameOfDatabase, projectLock, removeProjectSession } from '../../core/services/project.ts'
import type { Committed, Journal } from '../../core/services/project.ts'
import { staffForRole } from './staff-model.ts'

export interface Sessions {
  // The provider keeps its launch intent, credentials by lifetime in private storage.
  // Reconciliation adopts the committed launches and confirms that every losing launch is stopped.
  readonly reconcile: (project: Project) => Effect.Effect<void, Refusal>
  readonly launch: (staff: Staff, key: Of<typeof StaffSessionKey>) => Effect.Effect<Of<typeof Runner> | null, Refusal>
  readonly stop: (session: Exclude<StaffSession, { _tag: 'Ended' }>) => Effect.Effect<void, Refusal>
  readonly observe: (session: Exclude<StaffSession, { _tag: 'Ended' }>, ended?: 'Ended') => Effect.Effect<'Running' | 'Unknown' | 'Paused' | 'Ended', Refusal>
  readonly child: (session: LiveSession, staff: Staff, taskKey: Of<typeof TaskKey>,
    work: { readonly _tag: 'Work' } | { readonly _tag: 'Review'; readonly queuedIn: Of<typeof EventNumber> }) => Effect.Effect<void, Refusal>
  // Capability probes the adapter can run on a live session. watch reads the screen or
  // thread; answer sends a message and verifies its round trip.
  readonly watch: (session: LiveSession) => Effect.Effect<'Done' | 'Unavailable', Refusal>
  readonly answer: (session: LiveSession) => Effect.Effect<'Done' | 'Unavailable', Refusal>
}

export interface StaffSessionOperations {
  readonly launch: (
    staff: Of<typeof StaffKey>, key: Of<typeof StaffSessionKey>, staffedIn: Of<typeof EventNumber>,
  ) => Effect.Effect<Committed, Refusal>
  readonly end: (session: Of<typeof StaffSessionKey>) => Effect.Effect<Committed | null, Refusal>
  readonly recordUsage: (session: Of<typeof StaffSessionKey>, tokens: Of<typeof TokenCount>) => Effect.Effect<Committed | null, Refusal>
  readonly observe: (session: Of<typeof StaffSessionKey>) => Effect.Effect<Committed | null, Refusal>
  readonly check: (session: Of<typeof StaffSessionKey>) => Effect.Effect<Committed | null, Refusal>
  readonly child: (
    session: Of<typeof StaffSessionKey>, taskKey: Of<typeof TaskKey>, work: 'Work' | 'Review', staffedIn: Of<typeof EventNumber>,
  ) => Effect.Effect<Committed, Refusal>
}

const subagentLimit = (staff: Staff): number =>
  staff.subagents._tag === 'Present' ? Number(staff.subagents.count) : 0

// Join consecutive committed moves in journal order without changing the first event's
// identity; the combined state is the latest read.
const sequence = (...parts: readonly Committed[]): Committed => {
  const [first, ...rest] = parts
  if (!first) throw new Error('Expected a committed move')
  return {
    event: first.event,
    following: [...first.following, ...rest.flatMap((part) => [part.event, ...part.following])],
    state: parts[parts.length - 1]!.state,
  }
}

// The answer probe writes a marker into a session. One attempt per session per process:
// an unresolved marker is never reposted by another check tick. Keyed by the journal's
// database as well as the session so separate projects in one process never share a claim.
const answerAttempted = new Set<string>()
const answerKey = (journal: Journal, key: Of<typeof StaffSessionKey>) =>
  journal.database.href + '\0' + key

// Run the live checks a staff member is still missing: watching the session and a real
// message round trip. Either probe may fail without aborting the other. Answer-probe only
// when watching is Done: a shell left behind by a dead CLI echoes the marker. Never
// answer-probe the host's own session: that would inject a turn while it runs a command.
export const recordSessionChecks = (
  journal: Journal, project: Project, key: Of<typeof StaffSessionKey>,
  watch: (session: LiveSession) => Effect.Effect<'Done' | 'Unavailable', Refusal>,
  answer: (session: LiveSession) => Effect.Effect<'Done' | 'Unavailable', Refusal>,
): Effect.Effect<Committed | null, Refusal> => Effect.gen(function* () {
  const initial = project.sessions.get(key)
  if (initial?._tag !== 'Live') return null
  const staff = staffOfSession(project, initial)
  if (!staff) return null
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  let state = project
  let combined: Committed | null = null
  const has = (tag: Of<typeof StaffCheck>['_tag']) =>
    staffCheckFacts(project, events, staff.key).some(({ _tag }) => _tag === tag)
  const record = (check: Of<typeof StaffCheck>): Effect.Effect<void, Refusal> => Effect.gen(function* () {
    const committed = yield* recordStaffCheck(journal, state, key, check)
    if (!committed) return
    combined = combined === null ? committed : sequence(combined, committed)
    state = committed.state
  })
  let watchedDone = has('Watched')
  if (!watchedDone) {
    const watched = yield* Effect.result(watch(initial))
    if (Result.isSuccess(watched) && watched.success === 'Done') {
      yield* record({ _tag: 'Watched' })
      watchedDone = true
    }
  }
  const live = state.sessions.get(key)
  const host = staffOf(project, hostRole(project).key)?.key === staff.key ||
    boundHostSession(project)?.key === key
  if (watchedDone && live?._tag === 'Live' && !host && !has('Answered')) {
    const attempt = answerKey(journal, key)
    if (!answerAttempted.has(attempt)) {
      answerAttempted.add(attempt)
      const answered = yield* Effect.result(answer(live))
      if (Result.isSuccess(answered) && answered.success === 'Done') yield* record({ _tag: 'Answered' })
    }
  }
  return combined
})

export const staffSessionOperations = (
  directory: string, journal: Journal, provider: Sessions, review?: Effect.Effect<Committed | null, Refusal>,
  usage?: (
    session: Exclude<StaffSession, { _tag: 'Ended' }>, project: Project, startedAt: number | undefined,
  ) => Usage,
  refusals?: Readonly<{
    notStopped: (address: Extract<Runner, { _tag: 'Thread' }>) => Of<typeof Rationale>
    unrecorded: (address: Extract<Runner, { _tag: 'Thread' }>) => Of<typeof Rationale>
  }>,
): StaffSessionOperations => {
  const locked = <A>(run: (project: Project) => Effect.Effect<A, Refusal>) =>
    Effect.scoped(Effect.gen(function* () {
      yield* Effect.mapError(projectLock(directory, nameOfDatabase(journal.database)), () =>
        refuse('Unavailable', Rationale.make('Could not acquire the project session lock.')))
      const project = yield* readOpenProject(journal)
      yield* provider.reconcile(project)
      return yield* run(project)
    }))
  const changed = (operation: Effect.Effect<Committed, Refusal>) =>
    Effect.uninterruptible(Effect.catch(operation, (failure) =>
      Effect.andThen(Effect.flatMap(readOpenProject(journal), provider.reconcile), Effect.fail(failure)),
    ))
  const stale = () => Effect.fail(refuse('Stale', Rationale.make('Staffing or the addressed session has changed.')))
  const wrongMove = () => Effect.fail(refuse('WrongMove', Rationale.make('The addressed task or session cannot take that move.')))
  // The session's first journal event is the start of the window its provider store must fall
  // in. Only Codex needs it (its launch template carries no UUID); the other readers match by
  // the launched id alone.
  const startedAt = (session: Exclude<StaffSession, { _tag: 'Ended' }>) =>
    Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) =>
      events.find((event) => event.line === 'Session' && event.key === session.key)?.at.epochMilliseconds)
  // An explicit report (the owner's `--tokens` override) wins; otherwise ask the injected
  // reader. A reader that throws is NotReported, exactly like an unreadable store.
  const forget = (key: Of<typeof StaffSessionKey>) => {
    try { removeProjectSession(directory, journal.directory, key, nameOfDatabase(journal.database)) } catch {}
  }
  const measured = (project: Project, session: Exclude<StaffSession, { _tag: 'Ended' }>): Effect.Effect<Usage, Refusal> =>
    Effect.gen(function* () {
      if (!usage) return { _tag: 'NotReported' } as const
      const since = yield* startedAt(session)
      return yield* Effect.catch(
        Effect.try({ try: () => usage(session, project, since), catch: () => ({ _tag: 'NotReported' }) as const }),
        () => Effect.succeed({ _tag: 'NotReported' } as const),
      )
    })
  const end = (
    project: Project, session: Exclude<StaffSession, { _tag: 'Ended' }>, explicit?: Usage,
  ) => Effect.gen(function* () {
    yield* provider.stop(session)
    if ((yield* provider.observe(session, 'Ended')) !== 'Ended') {
      const why = session._tag !== 'Starting' && session.address._tag === 'Thread'
        ? refusals?.notStopped(session.address) ?? Rationale.make('The T3 Code thread has not stopped.')
        : Rationale.make('Could not confirm the session process stopped.')
      return yield* Effect.fail(refuse('Unavailable', why))
    }
    if (session._tag === 'Starting') {
      const ended = yield* cancelSession(journal, project, session.key)
      forget(session.key)
      return ended
    }
    let automatic: Usage | undefined
    let report = explicit
    if (report === undefined) {
      automatic = yield* measured(project, session)
      report = automatic
    }
    let before: Committed | undefined
    let state = project
    if (automatic?._tag === 'Reported') {
      const metered = yield* Effect.result(recordStaffCheck(journal, state, session.key, { _tag: 'Metered' }))
      if (Result.isSuccess(metered) && metered.success) {
        before = metered.success
        state = metered.success.state
      }
    }
    const ended = yield* observeSession(journal, state, session.key, 'Ended', report)
    forget(session.key)
    return before === undefined ? ended : sequence(before, ended)
  })
  return {
    launch: (staff, key, basis) => locked((project) => Effect.gen(function* () {
      if (project.sessions.has(key)) return yield* stale()
      const assigned = staffByKey(project, staff)
      if (!assigned) return yield* wrongMove()
      const activation = project.phase
      if ((activation._tag === 'Activating' || activation._tag === 'RollingBack' ||
          activation._tag === 'Active') &&
          staffOf(project, hostRole(project).key)?.key === assigned.key) return yield* wrongMove()
      const pending = latestSession(project, assigned)
      let state = project
      if (pending?._tag === 'Starting') {
        state = (yield* end(state, pending)).state
      }
      const eligible = sessionMayStart(state, staff, basis)
      if (Result.isFailure(eligible)) return yield* Effect.fail(eligible.failure)
      const reserved = yield* reserveSession(journal, state, key, eligible.success, basis)
      const started = yield* Effect.result(provider.launch(eligible.success, key))
      if (Result.isFailure(started)) {
        const pending = reserved.state.sessions.get(key)
        if (pending?._tag === 'Starting') yield* Effect.catch(end(reserved.state, pending), () => Effect.void)
        return yield* Effect.fail(started.failure)
      }
      if (started.success === null) return reserved
      const acked = yield* Effect.result(acknowledgeSession(journal, reserved.state, key, started.success))
      if (Result.isFailure(acked)) {
        const why = started.success._tag === 'Thread'
          ? refusals?.unrecorded(started.success) ?? Rationale.make('The staff session started but could not be recorded.')
          : Rationale.make('The staff session started but could not be recorded.')
        return yield* Effect.fail(refuse('Unavailable', why))
      }
      let committed = acked.success
      const startedCheck = yield* Effect.result(recordStaffCheck(journal, committed.state, key, { _tag: 'Started' }))
      if (Result.isSuccess(startedCheck) && startedCheck.success) committed = sequence(committed, startedCheck.success)
      const checks = yield* Effect.result(recordSessionChecks(
        journal, committed.state, key, provider.watch, provider.answer))
      if (Result.isSuccess(checks) && checks.success) committed = sequence(committed, checks.success)
      return committed
    })).pipe(Effect.tap(() => review ? Effect.asVoid(Effect.result(review)) : Effect.void)),
    end: (key) => locked((project) => {
      const session = project.sessions.get(key)
      if (!session) return wrongMove()
      return session._tag === 'Ended' ? Effect.succeed(null) : end(project, session)
    }),
    recordUsage: (key, tokens) => locked((project) => {
      const session = project.sessions.get(key)
      // A report corrects a paused or ended observation; a live session must pause or end
      // first, and the report never stops anything.
      if (session?._tag !== 'Paused' && session?._tag !== 'Ended') return wrongMove()
      return reportSessionUsage(journal, project, key, tokens)
    }),
    observe: (key) => locked((project) => Effect.gen(function* () {
      const session = project.sessions.get(key)
      if (!session || session._tag === 'Ended') return null
      const fact = yield* provider.observe(session)
      if (fact === 'Ended') return yield* end(project, session)
      if (session._tag === 'Live' && fact === 'Paused') {
        const report = yield* measured(project, session)
        const paused = yield* observeSession(journal, project, key, 'Paused', report)
        if (report._tag !== 'Reported') return paused
        const metered = yield* Effect.result(recordStaffCheck(journal, paused.state, key, { _tag: 'Metered' }))
        return Result.isSuccess(metered) && metered.success ? sequence(paused, metered.success) : paused
      }
      if (session._tag === 'Paused' && fact === 'Running') return yield* observeSession(journal, project, key, 'Live')
      return null
    })),
    check: (key) => locked((project) =>
      recordSessionChecks(journal, project, key, provider.watch, provider.answer)),
    child: (key, taskKey, work, basis) => locked((project) => Effect.gen(function* () {
      if (!activeWork(project)) return yield* wrongMove()
      if (basis !== staffedIn(project)) return yield* stale()
      const session = yield* staffAuthority(project, key)
      const staff = staffOfSession(project, session)
      if (!staff) return yield* stale()
      const task = project.tasks.get(taskKey)
      const open = (child: Parameters<Sessions['child']>[3], launchStaff: Staff) =>
        changed(Effect.andThen(provider.child(session, launchStaff, taskKey, child), startChild(journal, project, taskKey, session, work)))
      if (work === 'Review') {
        const reviewRole = task ? taskReviewer(task) : hostRole(project).key
        // A role with its own subagents takes the review itself; only a hosted review queues.
        if (!task || staffOf(project, reviewRole)?.subagents._tag !== 'None') {
          const queuedIn = yield* checkTaskReview(project, taskKey, session)
          return yield* open({ _tag: 'Review', queuedIn }, staffForRole(staff, reviewRole))
        }
        // Check the shared host FIFO before launching the provider's fresh child.
        const queuedIn = yield* checkTaskReviewGroup(project, taskKey, session)
        return yield* open({ _tag: 'Review', queuedIn }, staffForRole(staff, reviewRole))
      }
      if (task?.phase._tag !== 'Sent') return yield* wrongMove()
      const serving = staffOf(project, taskRole(task))
      if (!serving || serving.key !== staff.key)
        return yield* Effect.fail(refuse('WrongActor', Rationale.make('This staff does not serve the assigned role.')))
      if (Number(subagentCapacity(project, staff).usedSubagents) >= subagentLimit(staff))
        return yield* Effect.fail(refuse('NoCapacity', Rationale.make('The staff has no free subagent slot.')))
      return yield* open({ _tag: 'Work' }, staffForRole(staff, taskRole(task)))
    })),
  }
}
