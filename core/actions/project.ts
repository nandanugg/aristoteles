import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Context, DateTime, Effect, Result, Schema } from 'effect'
import {
  EventNumber, Name, ReadPosition, Rationale, hostSession, staffedIn, submissionParty, proposalLine, projectLine, staffing, taskLine, StoredEvent, Submission, liveSession, boundHostSession, pendingFix, refuse, reviewOutcome, taskDropNotice, taskDropRequest, budgetSpent, runLimit, runRoot, Version, latestGuidance, latestGuidanceItems,
  Staff, hostRole, projectStaffing, staffOf,
  type Project, type ProjectName, type ProposalKey, type ProposalValue, type TaskKey, type LiveSession, type Of, type Projection, type Refusal, type StoredActor, type Party,
  type StaffCheck, type StaffKey,
  proposalVersion, guidanceKey } from '../schema/project.ts'
import { acquireLock, dbPath, journalGuidance, lockPath, openProjectJournal, projectName, projectNames, releaseLock, sameGuidanceValue, waitForLock, workArea, type Committed, type GuidanceRow, type GuidanceStore, type Journal, type Write } from '../services/project.ts'
import type { History } from '../state/history.ts'
import { staffCheckFacts } from '../derived/project/staff-rows.ts'
import { returnedParts } from '../state/parent-review.ts'
import { reviewCohort } from '../state/host-review.ts'
import { requiredFollowing, companionKind, budgetRaise, directionApplyMove, onboardingAcceptMoves, type MoveInput } from '../state/required-following.ts'
import { reviewTask } from '../state/task-review.ts'
import { applyEvent, continueFolded, foldWithHistory, historyAfterEvent, historyBeforeEvent, openingConfiguration, readPosition, withCompletion } from '../state/project.ts'
import { relayingHostSession } from '../state/act.ts'
import { addedBudget, runOpenedAt, runSpentTokens } from '../state/history.ts'
import {
  appendAcceptedGuidance, appendOpeningGuidance, commitGuidance, discardGuidance, guidanceSource,
} from './guidance.ts'
import { guideText } from '../../guides/short.ts'
import { settingsOf } from '../schema/project.ts'

export type AuthenticatedActor =
  | { readonly _tag: 'Human'; readonly actor: Extract<StoredActor, { _tag: 'Human' }> }
  | { readonly _tag: 'Staff'; readonly session: LiveSession }
  | { readonly _tag: 'Host'; readonly session: LiveSession }
  | { readonly _tag: 'Review'; readonly session: LiveSession; readonly queuedIn: Of<typeof EventNumber> } & (
      | { readonly line: 'Task'; readonly key: Of<typeof TaskKey> }
      | { readonly line: 'Proposal'; readonly key: Of<typeof ProposalKey> }
    )
export class Authority extends Context.Service<Authority, {
  readonly actor: Effect.Effect<AuthenticatedActor, Refusal>
}>()('project/Authority') {}

export const CommitSubmission = Context.Reference<(
  request: Submission,
  actor: StoredActor, commit: Effect.Effect<Committed, Refusal>,
  preview: Effect.Effect<readonly StoredEvent[], Refusal>,
) => Effect.Effect<Committed, Refusal>>('project/CommitSubmission', {
  defaultValue: () => (_request, _actor, commit, _preview) => commit,
})

// The live adapter observes the opening host address and runs a staff trial through its
// runner seam. There is no fake default: callers provide the live probe (CLI/page) or a
// test service.
const StaffProbe = Context.Reference<Readonly<{
  readonly opening: () => Effect.Effect<readonly Of<typeof StaffCheck>[], Refusal>
  readonly trial: (staff: Omit<Staff, 'checks'>, project: Project) => Effect.Effect<readonly Of<typeof StaffCheck>[], Refusal>
}>>('project/StaffProbe', {
  defaultValue: () => ({
    opening: () => Effect.fail(refuse('Unavailable', Rationale.make('Open the project from a tmux pane or T3 Code thread so the host can be observed.'))),
    trial: () => Effect.fail(refuse('Unavailable', Rationale.make('The staff trial probe is unavailable.'))),
  }),
})

export const withStaffProbe = (probe: Readonly<{
  readonly opening: () => Effect.Effect<readonly Of<typeof StaffCheck>[], Refusal>
  readonly trial: (staff: Omit<Staff, 'checks'>, project: Project) => Effect.Effect<readonly Of<typeof StaffCheck>[], Refusal>
}>) => Effect.provideService(StaffProbe, probe)

type BuildMove = (state: Projection, events: readonly StoredEvent[], history: History) => Result.Result<MoveInput, Refusal>
type BuildMoves = (state: Projection, events: readonly StoredEvent[], history: History) =>
  Result.Result<readonly MoveInput[], Refusal>

// These moves share an append transaction. Each one is folded on its own line.
const followingMoves = (event: StoredEvent, project: Project, before: Projection, history: History,
  head?: Of<typeof TaskKey>): readonly MoveInput[] => {
  const required = requiredFollowing(event, project, history, head)
  if (required !== undefined) return required
  if (event.line === 'Session') {
    const input = { session: event.key }
    if (event.from === 'Starting' && event.move === 'next' && project.phase._tag === 'Activating' &&
        hostSession(project)?.key === event.key)
      return [{ line: 'Project', from: 'Activating', move: 'next', input }]
    return []
  }
  if (event.line === 'Task' && event.from === 'Raised') {
    const prior = before?.tasks.get(event.key)?.phase
    const current = project.tasks.get(event.key)?.phase
    if (prior?._tag !== 'Raised' || !before) return []
    const changedCause = event.move === 'assess' && prior.fix._tag === 'Assessed' && current?._tag === 'Raised' &&
      prior.fix.assessment.missed !== event.input.missed
    if (!changedCause) return []
    const proposal = pendingFix(project, event.key)
    const from = proposal?.phase._tag
    if (!proposal || (from !== 'Drafting' && from !== 'Reviewing' && from !== 'WaitingForOwner')) return []
    return [{ line: 'Proposal', key: proposal.key, move: 'remove', from, input: {} }]
  }
  if (event.line !== 'Proposal') return []
  if (event.move !== 'accept' && !(event.from === 'Reviewing' && event.move === 'next')) return []
  const proposal = project.proposals.get(event.key)
  if (proposal?.phase._tag !== 'Accepted') return []
  const moves: MoveInput[] = []
  const from = project.phase._tag
  const value = proposal.subject.value
  switch (value._tag) {
    case 'Staffing':
    case 'Role':
    case 'Settings':
      moves.push({ line: 'Project', move: 'apply', input: { _tag: 'Proposal' as const, proposal: event.key }, from })
      break
    case 'Direction':
    case 'Contract':
      break
    default: {
      const _never: never = value
      void _never
    }
  }
  const applyDirection = directionApplyMove(project, history.guidance, proposal)
  if (applyDirection) moves.push(applyDirection)
  if (proposal.subject._tag === 'Fix')
    moves.push({ line: 'Task', key: proposal.subject.task, from: 'Raised', move: 'applyFix', input: { proposal: event.key } })
  return moves
}

// A start refused because the run is spent still commits the Budget raise, so the run never
// stalls silently: the engine raises the root in its own transaction and the original refusal
// stands. A race that already moved the task is ignored.
export const raiseSpentRoot = (journal: Journal, key: Of<typeof TaskKey>): Effect.Effect<void, Refusal> =>
  Effect.gen(function* () {
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const folded = foldWithHistory(events, null, journalGuidance(journal).snapshot())
    if (Result.isFailure(folded) || !folded.success.state) return
    const { state, history } = folded.success
    const task = state.tasks.get(key)
    if (!task) return
    const root = runRoot(state, task)
    const at = yield* DateTime.now
    const limit = runLimit(root, addedBudget(history, root.key))
    if (limit === undefined) return
    const opened = runOpenedAt(history, root.key)
    const elapsedMs = opened === undefined ? 0 : Math.max(0, at.epochMilliseconds - opened.epochMilliseconds)
    if (budgetSpent(limit, runSpentTokens(history, root.key), elapsedMs)._tag !== 'Used') return
    const move = budgetRaise(root)
    if (!move) return
    // A race that already moved the task is ignored: the raise is best effort.
    yield* Effect.result(commitProjectMove(journal, { _tag: 'Human' }, state.read, () => Result.succeed(move)))
  })

export const commitProjectMove = (
  journal: Journal, actor: StoredActor, read: Of<typeof ReadPosition>, build: BuildMove,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = journalGuidance(journal).snapshot(),
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const at = yield* DateTime.now
  let attempted: MoveInput | undefined
  const edit: Write = (events, number) => Result.flatMap(foldWithHistory(events, null, guidance), (journal) => {
    const { state, history } = journal
    if (read > readPosition(state)) return Result.fail(refuse('Stale', Rationale.make('That read is ahead of the journal.')))
    return Result.flatMap(build(state, events, history), (move) => {
      attempted = move
      const entry: StoredEvent = { ...move, number, actor, read, at }
      if (!Schema.is(StoredEvent)(entry)) {
        return Result.fail(refuse('WrongMove', Rationale.make('The stored input must match the move on its line.')))
      }
      const beforeHistory = historyBeforeEvent(history, entry)
      return Result.flatMap(applyEvent(state, entry, beforeHistory), (primary) => {
        const nextHistory = withCompletion(historyAfterEvent(beforeHistory, entry, primary), primary, entry)
        const returning = returnedParts(primary, nextHistory, entry)
        if (Result.isFailure(returning)) return Result.fail(returning.failure)
        const moves: readonly MoveInput[] = returning.success.length
          ? returning.success.map(({ key, reason }) => ({ line: 'Task', key, from: 'Done', move: 'back', input: reason }))
          : followingMoves(entry, primary, state, nextHistory)
        const following: StoredEvent[] = []
        const append = (moves: readonly MoveInput[]) => {
          for (const move of moves) {
            const next = entry.number + following.length + 1
            if (!Schema.is(EventNumber)(next))
              return Result.fail(refuse('Unavailable', Rationale.make('The project journal has no event numbers left.')))
            following.push({ ...move, number: next, actor: { _tag: 'Human' }, read: ReadPosition.make(next - 1), at })
          }
          return Result.succeed(undefined)
        }
        const planned = append(moves)
        if (Result.isFailure(planned)) return Result.fail(planned.failure)
        // A relayed act's move carries its ordinary consequences in the same batch.
        const moveCompanions = (): Result.Result<readonly MoveInput[], Refusal> => {
          if (entry.line !== 'Act' || !following.length) return Result.succeed([])
          let simulated = primary
          let stepHistory = nextHistory
          const extra: MoveInput[] = []
          for (const move of following) {
            const before = historyBeforeEvent(stepHistory, move)
            const applied = applyEvent(simulated, move, before)
            if (Result.isFailure(applied)) return Result.fail(applied.failure)
            simulated = applied.success
            stepHistory = withCompletion(historyAfterEvent(before, move, simulated), simulated, move)
            extra.push(...(requiredFollowing(move, simulated, stepHistory) ?? []))
          }
          return Result.succeed(extra)
        }
        const companions = Result.flatMap(moveCompanions(), (extra) => {
          const grown = append(extra)
          return Result.isFailure(grown) ? grown : Result.succeed(undefined)
        })
        if (Result.isFailure(companions)) return Result.fail(companions.failure)
        // An accepted contract application returns the parts its finding cited in the
        // same batch, so the repair and the rework land together.
        const companionReturns = (): Result.Result<readonly MoveInput[], Refusal> => {
          if (!following.some(({ line, move }) => line === 'Task' && move === 'applyFix')) return Result.succeed([])
          let simulated = primary
          let stepHistory = nextHistory
          const returns: MoveInput[] = []
          for (const item of following) {
            const before = historyBeforeEvent(stepHistory, item)
            const applied = applyEvent(simulated, item, before)
            if (Result.isFailure(applied)) return Result.fail(applied.failure)
            simulated = applied.success
            stepHistory = withCompletion(historyAfterEvent(before, item, simulated), simulated, item)
            const returning = returnedParts(simulated, stepHistory, item)
            if (Result.isFailure(returning)) return Result.fail(returning.failure)
            for (const part of returning.success)
              returns.push({ line: 'Task', key: part.key, from: 'Done', move: 'back', input: part.reason })
          }
          return Result.succeed(returns)
        }
        const returned = Result.flatMap(companionReturns(), (extra) => {
          const grown = append(extra)
          return Result.isFailure(grown) ? grown : Result.succeed(undefined)
        })
        if (Result.isFailure(returned)) return Result.fail(returned.failure)
        if (!following.length && companionKind(entry) === 'Independent') return Result.succeed({ event: entry, following, state: primary })
        const folded = continueFolded([entry, ...following], journal)
        if (Result.isFailure(folded)) return Result.fail(folded.failure)
        const next = folded.success.state
        return next ? Result.succeed({ event: entry, following, state: next })
          : Result.fail(refuse('WrongMove', Rationale.make('Apply these moves to an open project.')))
      })
    })
  })
  const committed = yield* Effect.result(journal.transact(edit))
  if (Result.isFailure(committed)) {
    if (committed.failure.code === 'WrongMove' && attempted?.line === 'Task' &&
        attempted.from === 'Sent' && attempted.move === 'next')
      yield* raiseSpentRoot(journal, attempted.key)
    return yield* Effect.fail(committed.failure)
  }
  return committed.success
})

// The events a batch submission would append: the primary move, its companions, and the
// companions each follow appends. Planning applies and folds the same moves a commit would,
// so a preview and the commit that follows it accept and refuse exactly alike.
const planProjectMoves = (
  state: Project, events: readonly StoredEvent[], history: History, number: number,
  actor: StoredActor, read: Of<typeof ReadPosition>, at: Of<typeof StoredEvent>['at'],
  build: BuildMoves, head?: Of<typeof TaskKey>, chainReads = false,
): Result.Result<readonly StoredEvent[], Refusal> => {
  if (read > readPosition(state)) return Result.fail(refuse('Stale', Rationale.make('That read is ahead of the journal.')))
  return Result.flatMap(build(state, events, history), (moves) => {
    if (!moves.length) return Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the current phase.')))
    let simulated: Project = state
    let nextHistory = history
    const written: StoredEvent[] = []
    const chained = chainReads
    const append = (move: MoveInput, before: Project, companion = false, chain = false): Result.Result<undefined, Refusal> => {
      const eventNumber = EventNumber.make(Math.min(number + written.length, Number.MAX_SAFE_INTEGER))
      const entry: StoredEvent = { ...move, number: eventNumber,
        actor: companion ? { _tag: 'Human' } : actor,
        read: companion || (chained && written.length > 0)
          ? ReadPosition.make(eventNumber - 1) : read, at }
      if (!Schema.is(StoredEvent)(entry))
        return Result.fail(refuse('WrongMove', Rationale.make('The stored input must match the move on its line.')))
      written.push(entry)
      nextHistory = historyBeforeEvent(nextHistory, entry)
      const applied = applyEvent(simulated, entry, nextHistory)
      if (Result.isFailure(applied)) { return Result.fail(applied.failure) }
      simulated = applied.success
      nextHistory = historyAfterEvent(nextHistory, entry, simulated)
      nextHistory = withCompletion(nextHistory, simulated, entry)
      const returning = returnedParts(simulated, nextHistory, entry)
      if (Result.isFailure(returning)) return Result.fail(returning.failure)
      // A relayed act's move carries its own ordinary companions in the same batch.
      const following: readonly MoveInput[] = returning.success.length
        ? returning.success.map(({ key, reason }) => ({ line: 'Task', key, from: 'Done', move: 'back', input: reason }))
        : companion
          ? chain ? requiredFollowing(entry, simulated, nextHistory) ?? [] : []
          : followingMoves(entry, simulated, before, nextHistory, head)
      for (const follow of following) {
        const grown = append(follow, simulated, true, !companion && entry.line === 'Act')
        if (Result.isFailure(grown)) return Result.fail(grown.failure)
      }
      return Result.succeed(undefined)
    }
    for (const move of moves) {
      const before = simulated
      const appended = append(move, before)
      if (Result.isFailure(appended)) return Result.fail(appended.failure)
    }
    return Result.succeed(written)
  })
}

// A batch form of commitProjectMove: one transaction opens a review group, applies each
// member's planned move at its own number, appends each move's companions, and folds the
// whole batch once at the end.
export const commitProjectMoves = (
  journal: Journal, actor: StoredActor, read: Of<typeof ReadPosition>, build: BuildMoves,
  head?: Of<typeof TaskKey>,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = journalGuidance(journal).snapshot(),
  chainReads = false, suppliedAt?: Of<typeof StoredEvent>['at'],
): Effect.Effect<Committed, Refusal> => Effect.gen(function* () {
  const at = suppliedAt ?? (yield* DateTime.now)
  const edit: Write = (events, number) => Result.flatMap(foldWithHistory(events, null, guidance), (journalFold) => {
    const { state, history } = journalFold
    return Result.flatMap(planProjectMoves(state!, events, history, number, actor, read, at, build, head, chainReads), (written) => {
      const folded = continueFolded(written, journalFold)
      if (Result.isFailure(folded)) return Result.fail(folded.failure)
      const next = folded.success.state
      return next
        ? Result.succeed({ event: written[0]!, following: written.slice(1), state: next })
        : Result.fail(refuse('WrongMove', Rationale.make('Apply these moves to an open project.')))
    })
  })
  return yield* journal.transact(edit)
})

// Validate a batch before its external consequences run, under the same lock: a refused
// acceptance appends nothing and stops nothing. Returns the exact events a commit would
// append, so the caller stops each recheck child the acceptance supersedes.
export const previewProjectMoves = (
  journal: Journal, actor: StoredActor, read: Of<typeof ReadPosition>, build: BuildMoves,
  head?: Of<typeof TaskKey>,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue> = journalGuidance(journal).snapshot(),
  chainReads = false, suppliedAt?: Of<typeof StoredEvent>['at'],
): Effect.Effect<readonly StoredEvent[], Refusal> => Effect.gen(function* () {
  const at = suppliedAt ?? (yield* DateTime.now)
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  const journalFold = yield* Effect.fromResult(foldWithHistory(events, null, guidance))
  return yield* Effect.fromResult(planProjectMoves(
    journalFold.state!, events, journalFold.history, (events.at(-1)?.number ?? 0) + 1,
    actor, read, at, build, head, chainReads))
})

const wrongActor = () => refuse('WrongActor', Rationale.make('Use the input for your authenticated actor.'))
const retired = () => refuse('RetiredSession', Rationale.make(guideText('pointer/Retired')))
const readSubmission = Schema.decodeUnknownEffect(Submission, { onExcessProperty: 'error' })

const staffCheckOrder: readonly Of<typeof StaffCheck>[] = [
  { _tag: 'Started' }, { _tag: 'Answered' }, { _tag: 'Watched' }, { _tag: 'Stopped' }, { _tag: 'Metered' },
]

const normalizeChecks = (checks: readonly Of<typeof StaffCheck>[]): readonly Of<typeof StaffCheck>[] => {
  const passed = new Set(checks.map(({ _tag }) => _tag))
  return staffCheckOrder.filter(({ _tag }) => passed.has(_tag))
}

const failedChecks = (checks: readonly Of<typeof StaffCheck>[]): readonly Of<typeof StaffCheck>['_tag'][] => {
  const passed = new Set(checks.map(({ _tag }) => _tag))
  return staffCheckOrder.map(({ _tag }) => _tag).filter((tag) => !passed.has(tag))
}

const sameStaffConfig = (left: Omit<Staff, 'checks'>, right: Omit<Staff, 'checks'>): boolean => {
  if (left.launch !== right.launch || left.model !== right.model) return false
  if (left.brief._tag !== right.brief._tag) return false
  if (left.brief._tag === 'Present' && right.brief._tag === 'Present' && left.brief.text !== right.brief.text)
    return false
  if (left.subagents._tag !== right.subagents._tag) return false
  if (left.subagents._tag === 'None' || right.subagents._tag === 'None') return true
  if (left.subagents.count !== right.subagents.count || left.subagents.model !== right.subagents.model)
    return false
  const leftRoles = new Set(left.subagents.roles)
  return leftRoles.size === new Set(right.subagents.roles).size &&
    right.subagents.roles.every((role) => leftRoles.has(role))
}

type PreparedSubmission = Readonly<{
  readonly projectOpen: Of<typeof projectLine.null.moves.open.input> | undefined
  readonly proposalOpen: Of<typeof proposalLine.null.moves.open.input> | undefined
  readonly proposalFirst: Of<typeof proposalLine.null.moves.submit.input> | undefined
  readonly proposalDraft: Of<typeof proposalLine.Drafting.moves.submit.input> | undefined
}>
const emptyPrepared: PreparedSubmission = {
  projectOpen: undefined, proposalOpen: undefined, proposalFirst: undefined, proposalDraft: undefined,
}

const prepareSubmission = (
  request: Submission, project: Projection, history: History, events: readonly StoredEvent[],
): Effect.Effect<PreparedSubmission, Refusal> =>
  Effect.gen(function* () {
    const probe = yield* StaffProbe
    if (request.line === 'Project' && request.move === 'open') {
      const passed = normalizeChecks(yield* probe.opening())
      if (!passed.some(({ _tag }) => _tag === 'Started'))
        return yield* Effect.fail(refuse('Unavailable', Rationale.make(
          'Open the project from a tmux pane or T3 Code thread so the host can be observed.')))
      const staff = Schema.decodeUnknownSync(Staff)({
        ...request.input.staff,
        checks: passed,
      })
      return { ...emptyPrepared, projectOpen: { ...request.input, staff } }
    }
    if (request.line !== 'Proposal') return emptyPrepared
    if (request.move !== 'open' && request.move !== 'submit') return emptyPrepared
    if (!project) return emptyPrepared
    const existing = project.proposals.get(request.key)
    const priorDraft = existing?.subject.value._tag === 'Staffing' ? existing.subject.value : undefined
    const accepted = projectStaffing(project, history.guidance)
    const hostKey = hostRole(project).key
    const acceptedHost = staffOf(project, hostKey, history.guidance)?.key
    const enrichStaff = (staff: ReadonlyMap<Of<typeof StaffKey>, Omit<Staff, 'checks'>>) => Effect.gen(function* () {
      const checked = new Map<Of<typeof StaffKey>, Staff>()
      for (const [key, member] of staff) {
        const host = member.roles.includes(hostKey) || key === acceptedHost
        let checks: readonly Of<typeof StaffCheck>[]
        if (host) {
          checks = normalizeChecks(staffCheckFacts(project, events, key))
          if (checks.length === 0)
            return yield* Effect.fail(refuse('InvalidInput', Rationale.make(
              `The host staff ${key} has no bound-session staff checks.`)))
        } else {
          const priorAccepted = accepted?.staff.get(key)
          const prior = priorDraft?.staff.get(key)
          const kept = priorAccepted && sameStaffConfig(priorAccepted, member) ? priorAccepted.checks
            : prior && sameStaffConfig(prior, member) ? prior.checks
              : undefined
          if (kept) {
            checks = normalizeChecks(kept)
          } else {
            checks = normalizeChecks(yield* probe.trial(member, project))
            if (checks.length === 0)
              return yield* Effect.fail(refuse('InvalidInput', Rationale.make(
                `Staff ${key} passed none of the staff checks; failed: ${failedChecks(checks).join(', ')}.`)))
          }
        }
        checked.set(key, Schema.decodeUnknownSync(Staff)({ ...member, checks }))
      }
      return checked
    })
    const checksByKey = (checked: ReadonlyMap<Of<typeof StaffKey>, Staff>) => {
      const checks = new Map<string, readonly Of<typeof StaffCheck>[]>()
      for (const [key, member] of checked) checks.set(String(key), member.checks)
      return checks
    }
    if (request.move === 'open') {
      const input = request.input
      const encoded = Schema.encodeSync(proposalLine.null.moves.open.submission.input)(input)
      if (input.subject._tag === 'Onboarding' && input.value._tag === 'Staffing' &&
          encoded.subject._tag === 'Onboarding' && encoded.value._tag === 'Staffing' && 'staff' in encoded.value) {
        const checks = checksByKey(yield* enrichStaff(input.value.staff))
        return {
          ...emptyPrepared,
          proposalOpen: Schema.decodeUnknownSync(proposalLine.null.moves.open.input)({
            ...encoded,
            value: {
              ...encoded.value,
              staff: encoded.value.staff.map((member) => ({
                ...member, checks: checks.get(String(member.key)) ?? [],
              })),
            },
          }),
        }
      }
      return {
        ...emptyPrepared,
        proposalOpen: Schema.decodeUnknownSync(proposalLine.null.moves.open.input)(encoded),
      }
    }
    const input = request.input
    if ('subject' in input) {
      const encoded = Schema.encodeSync(proposalLine.null.moves.submit.submission.input)(input)
      if (input.subject._tag === 'Fix' && input.value._tag === 'Staffing' &&
          encoded.subject._tag === 'Fix' && encoded.value._tag === 'Staffing' && 'staff' in encoded.value) {
        const checks = checksByKey(yield* enrichStaff(input.value.staff))
        return {
          ...emptyPrepared,
          proposalFirst: Schema.decodeUnknownSync(proposalLine.null.moves.submit.input)({
            ...encoded,
            value: {
              ...encoded.value,
              staff: encoded.value.staff.map((member) => ({
                ...member, checks: checks.get(String(member.key)) ?? [],
              })),
            },
          }),
        }
      }
      return {
        ...emptyPrepared,
        proposalFirst: Schema.decodeUnknownSync(proposalLine.null.moves.submit.input)(encoded),
      }
    }
    const encoded = Schema.encodeSync(proposalLine.Drafting.moves.submit.submission.input)(input)
    if (input.value._tag === 'Staffing' && encoded.value._tag === 'Staffing' && 'staff' in encoded.value) {
      const checks = checksByKey(yield* enrichStaff(input.value.staff))
      return {
        ...emptyPrepared,
        proposalDraft: Schema.decodeUnknownSync(proposalLine.Drafting.moves.submit.input)({
          ...encoded,
          value: {
            ...encoded.value,
            staff: encoded.value.staff.map((member) => ({
              ...member, checks: checks.get(String(member.key)) ?? [],
            })),
          },
        }),
      }
    }
    return {
      ...emptyPrepared,
      proposalDraft: Schema.decodeUnknownSync(proposalLine.Drafting.moves.submit.input)(encoded),
    }
  })

const maySubmit = (actor: AuthenticatedActor, party: Party | undefined) => {
  switch (party) {
    case 'Sender': return actor._tag === 'Human' || actor._tag === 'Staff'
    case 'Owner': return actor._tag === 'Human'
    case 'Host': return actor._tag === 'Host'
    case 'Reviewer': return actor._tag === 'Review' || actor._tag === 'Human'
    case 'Pipeline':
    case 'Assignee': return actor._tag === 'Staff'
    case 'Staff': return actor._tag === 'Staff' || actor._tag === 'Review'
    case 'Anyone':
    case 'Recipient':
    case 'Proposer': return actor._tag === 'Human' || actor._tag === 'Staff' || actor._tag === 'Host'
    default: return false
  }
}

const moveFor = (
  project: Projection, request: Submission, authenticated: AuthenticatedActor,
  history: History, prepared: PreparedSubmission = emptyPrepared,
): Result.Result<MoveInput | readonly MoveInput[], Refusal> => {
  // A decoded submission carries its move tag; the stored event keeps line, move and input only.
  const moved = (input: MoveInput & { readonly _tag?: string }) => {
    const { _tag: _discard, ...move } = input
    return Result.succeed(move)
  }
  if (request.line === 'Project') {
    const { _tag: _discard, ...projectMove } = request
    if (projectMove.move === 'open') {
      if (!prepared.projectOpen)
        return Result.fail(refuse('InvalidInput', Rationale.make('The opening input was not prepared.')))
      const folderReady = latestGuidanceItems(history.snapshot, 'Direction').length > 0 &&
        latestGuidanceItems(history.snapshot, 'Staffing').length > 0
      const open = { ...projectMove, from: null,
        input: openingConfiguration(prepared.projectOpen, folderReady ? 'Started' : 'Onboarding') }
      if (!folderReady) return Result.succeed(open)
      const latest = (['Direction', 'Role', 'Staffing', 'Settings'] as const).flatMap((kind) =>
        latestGuidanceItems(history.snapshot, kind).map(({ name, number }) => ({ kind, name, number })))
      return Result.succeed([open, ...latest.map((version) => ({
        line: 'Project' as const, from: 'Started' as const, move: 'apply' as const,
        input: { _tag: 'Version' as const, version },
      }))])
    }
    if (projectMove.move === 'next') {
      if (!project || project.phase._tag !== 'Onboarding')
        return Result.succeed({ ...projectMove, from: 'Onboarding' })
      const onboarding = [...project.proposals.values()].filter((proposal) => proposal.subject._tag === 'Onboarding')
      if (onboarding.some(({ phase }) => phase._tag === 'Drafting' || phase._tag === 'Reviewing'))
        return Result.fail(refuse('WrongMove', Rationale.make('Every onboarding draft must be submitted before activation.')))
      if (onboarding.some(({ questions }) => [...questions.values()].some((question) => question.state._tag === 'Open')))
        return Result.fail(refuse('InvalidInput', Rationale.make('Answer the onboarding questions before activation.')))
      return Result.succeed([...onboardingAcceptMoves(project), { ...projectMove, from: 'Onboarding' as const }])
    }
    return Result.fail(refuse('WrongMove', Rationale.make('That move does not follow the current project phase.')))
  }
  if (!project) return Result.fail(refuse('WrongMove', Rationale.make('Open the project first.')))
  if (request.line === 'Act') {
    // The same act-gate permission the fold checks: the live onboarding host may relay, while
    // every other phase keeps the bound host session (core/state/act.ts).
    if (authenticated._tag !== 'Host' ||
        relayingHostSession(project)?.key !== authenticated.session.key)
      return Result.fail(wrongActor())
    return moved({ ...request, from: null })
  }
  const current = authenticated._tag === 'Staff' || authenticated._tag === 'Review'
    ? liveSession(project, authenticated.session.key) : null
  if ((authenticated._tag === 'Staff' || authenticated._tag === 'Review') &&
      current?.staff !== authenticated.session.staff) return Result.fail(retired())
  if (request.line === 'Task') {
    if (request.move === 'open') {
      if (request.input._tag === 'Partition')
        return authenticated._tag === 'Human' ? moved({ ...request, from: null }) : Result.fail(wrongActor())
      const activation = project.phase
      if (authenticated._tag !== 'Host' || activation._tag !== 'Started' ||
          authenticated.session.key !== boundHostSession(project)?.key)
        return Result.fail(retired())
      return moved({ ...request, from: null, input: request.input })
    }
    if (request.move === 'split') {
      const from = project.tasks.get(request.key)?.phase._tag
      if (from === 'Sent' || from === 'Raised' || from === 'Split')
        return moved({ ...request, from })
      return Result.fail(refuse('WrongMove', Rationale.make('Split a sent, raised, or already split task.')))
    }
    if (request.move === 'joinParts' || request.move === 'redistribute') return moved({ ...request, from: 'Split' })
    if (request.move === 'tooBig') {
      const { reason: _reason, ...problem } = request.input
      return moved({ line: 'Task', key: request.key, from: 'Sent', move: 'raise',
        input: { _tag: 'Brief', ...problem } })
    }
    if (request.move === 'back') return moved({ ...request, from: 'Raised' })
    if (request.move === 'drop') {
      const from = project.tasks.get(request.key)?.phase._tag
      // A working task's sender drop is stored as Working.stop{Drop}; CLI and page keep `drop`.
      if (from === 'Working')
        return moved({ line: 'Task', key: request.key, from, move: 'stop', input: { _tag: 'Drop', why: request.input.why } })
      if (from === 'Sent' || from === 'Split' || from === 'Reviewing' ||
          from === 'ReadyToReview' || from === 'Raised' || from === 'Dropped')
        return moved({ ...request, from })
      return Result.fail(refuse('WrongMove', Rationale.make('That task cannot be dropped from its current phase.')))
    }
    if (request.move === 'assess' || request.move === 'tryAgain' || request.move === 'takeAsIs')
      return moved({ ...request, from: 'Raised' })
    if (request.move === 'addBudget') {
      const from = project.tasks.get(request.key)?.phase._tag
      if (from === 'Raised' || from === 'Sent' || from === 'Working' || from === 'Split')
        return moved({ ...request, from })
      return Result.fail(refuse('WrongMove', Rationale.make('Add budget to a spent or Budget-raised run root.')))
    }
    // The workers raise their own work; the owner never submits a work raise.
    if (request.move === 'raise' && authenticated._tag === 'Human') return Result.fail(wrongActor())
    const task = project.tasks.get(request.key)
    if (!current) return Result.fail(retired())
    const { line, key } = request
    if (request.move === 'stopped') {
      if (!task) return Result.fail(retired())
      const phase = task.phase
      if (phase._tag !== 'Requested') return Result.fail(retired())
      if (authenticated._tag !== 'Staff' && authenticated._tag !== 'Review') return Result.fail(retired())
      if (phase.work._tag === 'Attempt') {
        if (authenticated._tag !== 'Staff' || authenticated.session.key !== phase.work.session)
          return Result.fail(retired())
        if (request.input._tag !== 'Work' || request.input.attempt !== phase.work.attempt)
          return Result.fail(retired())
      } else {
        const { assignment } = phase.work
        // The named session's review credential, already bound to the group's head, is the
        // only authority for a Review stop.
        if (authenticated._tag !== 'Review' || authenticated.line !== line ||
            authenticated.queuedIn !== assignment.queuedIn ||
            authenticated.session.key !== assignment.actor.key ||
            request.input._tag !== 'Review' || request.input.queuedIn !== assignment.queuedIn)
          return Result.fail(retired())
      }
      return moved({ ...request, from: 'Requested', input: request.input })
    }
    if (request.move === 'review') {
      const group = request.input.members
      const head = project.tasks.get(request.key)
      const stopping = head ? taskDropRequest(head) : undefined
      if (stopping) return Result.fail(refuse('WrongMove', taskDropNotice(stopping)))
      const phase = head?.phase
      if (!head || authenticated._tag !== 'Review' || authenticated.line !== 'Task' ||
          phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned' ||
          phase.assignment.actor.key !== current.key ||
          phase.assignment.queuedIn !== authenticated.queuedIn) return Result.fail(retired())
      // A member whose stop the sender requested is no longer reviewable; name the stop
      // before the cohort check so the staff sees what it owes instead of a group mismatch.
      for (const member of group) {
        const held = project.tasks.get(member.task)
        const pending = held && taskDropRequest(held)
        if (pending) return Result.fail(refuse('WrongMove', taskDropNotice(pending)))
      }
      // The cohort is derived from the state before the report, never from the submitted
      // order: a group report is all or nothing, and every member's findings are required.
      const cohort = reviewCohort(project, head.key)
      if (cohort[0]?.key !== head.key)
        return Result.fail(refuse('WrongMove', Rationale.make('Start a group report at the group’s head.')))
      if (cohort.length !== group.length || cohort.some((task) =>
        !group.some(({ task: key }) => key === task.key)))
        return Result.fail(refuse('InvalidEvidence', Rationale.make(
          'Report one set of findings for every member of this review group.')))
      const moves: MoveInput[] = []
      for (const task of cohort) {
        const findings = group.find(({ task: key }) => key === task.key)!.findings
        const stopping = taskDropRequest(task)
        if (stopping) return Result.fail(refuse('WrongMove', Rationale.make(
          'The sender requested a stop. Confirm the stop before dropping the task.')))
        const reviewing = task.phase
        if (reviewing?._tag !== 'Reviewing' || reviewing.assignment._tag !== 'Assigned' ||
            reviewing.assignment.actor.key !== current.key ||
            reviewing.assignment.queuedIn !== authenticated.queuedIn) return Result.fail(retired())
        const report = { queuedIn: authenticated.queuedIn, findings }
        const reviewed = reviewTask(project, task, reviewing, findings, history)
        if (Result.isFailure(reviewed)) return Result.fail(reviewed.failure)
        switch (reviewed.success._tag) {
          case 'Raised': {
            if (reviewed.success.cause._tag !== 'Work')
              return Result.fail(refuse('WrongMove', Rationale.make('A review raises its own work problem.')))
            moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'raise',
              input: { _tag: 'Review', ...report, reason: reviewed.success.cause.reason } })
            break
          }
          case 'Done': moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'next',
            input: report }); break
          default: moves.push({ line: 'Task', key: task.key, from: 'Reviewing', move: 'back',
            input: { _tag: 'Review', ...report } })
        }
      }
      return Result.succeed(moves)
    }
    if (task?.phase._tag === 'Working' && task.phase.attempt.actor.key !== current.key) return Result.fail(retired())
    if (request.move === 'raise')
      return moved({ line, key, from: 'Working', move: 'raise', input: request.input })
    if (request.move === 'track') {
      if (task?.phase._tag !== 'Working') return Result.fail(refuse('WrongMove', Rationale.make(
        'Record an operation only while this attempt is working.')))
      return moved({ line, key, from: 'Working', move: 'track', input: request.input })
    }
    const { input } = request
    if (Schema.is(taskLine.Working.moves.next.submission.input)(input))
      return moved({ line, key, from: 'Working', move: 'next', input })
    return moved({ line, key, from: 'Sent', move: 'next', input: {
      staffedIn: staffedIn(project), where: 'Session',
    } })
  }
  if (request.line === 'Question') {
    if (request.move === 'open') return moved({ ...request, from: null })
    return moved({ ...request, from: 'Open' })
  }
  switch (request.move) {
    case 'open': {
      const input = prepared.proposalOpen
      if (!input) return Result.fail(refuse('InvalidInput', Rationale.make('The proposal opening input was not prepared.')))
      if (input.subject._tag !== 'Onboarding' || input.previous._tag !== 'None')
        return moved({ ...request, from: null, input })
      const value = input.value
      if (value._tag === 'Settings' && project) {
        const current = settingsOf(project, history.guidance)
        if (current.retryLimit === value.retryLimit && current.hostWait === value.hostWait)
          return Result.fail(refuse('InvalidInput', Rationale.make('Change at least one setting.')))
      }
      const item: { readonly kind: Version['kind']; readonly name: Of<typeof Name> } | undefined = (() => {
        switch (value._tag) {
          case 'Direction': return { kind: 'Direction', name: value.name }
          case 'Staffing': return { kind: 'Staffing', name: Name.make('staffing') }
          case 'Settings': return { kind: 'Settings', name: Name.make('settings') }
          case 'Role': {
            const { change } = value
            switch (change._tag) {
              case 'Added': return { kind: 'Role', name: Name.make('role:' + request.key.slice('proposal:'.length)) }
              case 'Edited':
              case 'Removed': return { kind: 'Role', name: Name.make(String(change.role)) }
              default: {
                const _never: never = change
                return _never
              }
            }
          }
          case 'Contract': return undefined
          default: {
            const _never: never = value
            return _never
          }
        }
      })()
      const latest = item ? latestGuidance(history.guidance, item.kind, item.name) : undefined
      const previous = latest && item
        ? { _tag: 'Version' as const, version: { ...item, number: latest.number } }
        : input.previous
      return moved({ ...request, from: null, input: { ...input, previous } })
    }
    case 'submit': {
      if (prepared.proposalFirst)
        return moved({ ...request, input: prepared.proposalFirst, from: null })
      const draft = prepared.proposalDraft
      if (!draft) return Result.fail(refuse('InvalidInput', Rationale.make('The proposal submission input was not prepared.')))
      const submittedValue = draft.value
      if (submittedValue._tag === 'Settings' && project) {
        const current = settingsOf(project, history.guidance)
        if (current.retryLimit === submittedValue.retryLimit && current.hostWait === submittedValue.hostWait)
          return Result.fail(refuse('InvalidInput', Rationale.make('Change at least one setting.')))
      }
      return moved({ ...request, input: draft, from: 'Drafting' })
    }
    case 'remove': {
      // The proposal's own record names its subject; a Drafting Onboarding draft is removed by
      // its proposer's owner, while a Fix or Contract draft keeps its linked-task rules.
      const stage = project.proposals.get(request.key)
      return stage?.phase._tag === 'Drafting'
        ? moved({ ...request, from: 'Drafting', input: {} })
        : moved({ ...request, from: 'WaitingForOwner', input: {} })
    }
    case 'accept': {
      // A Settings change is accepted from its own draft; every other accept waits for
      // the owner after its review. Onboarding drafts are accepted together by Accept and
      // activate while the project is in Onboarding.
      const stage = project.proposals.get(request.key)
      if (project.phase._tag === 'Onboarding' && stage?.subject._tag === 'Onboarding')
        return Result.fail(refuse('WrongMove', Rationale.make('Onboarding drafts are accepted together by Accept and activate.')))
      const from = stage?.phase._tag === 'Drafting' && stage.subject.value._tag === 'Settings'
        ? 'Drafting' : 'WaitingForOwner'
      return moved({ ...request, from })
    }
    case 'sendBack': return moved({ ...request, from: 'WaitingForOwner' })
    case 'review': {
      const { line, key, input: { findings, risk } } = request
      const phase = project.proposals.get(key)?.phase
      if (!current || authenticated._tag !== 'Review' || phase?._tag !== 'Reviewing' ||
          authenticated.line !== line || authenticated.key !== key ||
          phase.assignment._tag !== 'Assigned' || phase.assignment.actor.key !== current.key ||
          phase.assignment.queuedIn !== authenticated.queuedIn) return Result.fail(retired())
      const input = { queuedIn: authenticated.queuedIn, findings, risk }
      return reviewOutcome(findings) === 'Holds'
        ? moved({ line, key, from: 'Reviewing', move: 'next', input })
        : moved({ line, key, from: 'Reviewing', move: 'sendBack', input })
    }
  }
}
// The submission input carries `members`; a single review's findings are a group of one.
const normalizeReview = (input: unknown): unknown => {
  if (typeof input !== 'object' || input === null) return input
  const record = input as Record<string, unknown>
  if (record.line !== 'Task' || record.move !== 'review') return input
  const value = record.input
  if (typeof value !== 'object' || value === null || 'members' in value) return input
  if (!('findings' in value)) return input
  return { ...record, input: { members: [{ task: record.key, findings: value.findings }] } }
}

export const submit = (
  journal: Journal, input: unknown, options: { readonly settingsAtOnce?: boolean } = {},
): Effect.Effect<Committed, Refusal, Authority> =>
  Effect.flatMap(
    Effect.mapError(readSubmission(normalizeReview(input)), () =>
      refuse('InvalidInput', Rationale.make('The submission does not match the checked input.'))),
    (request) => submitChecked(journal, request, options),
  )

export type GuidanceSync = Readonly<{
  readonly status: 'Synced' | 'Current'
  readonly notices: readonly Of<typeof Rationale>[]
}>

const pendingVersion = (row: { readonly kind: Of<typeof Version>['kind']; readonly name: string; readonly version: Of<typeof Version>['number'] }): Of<typeof Version> =>
  ({ kind: row.kind, name: Name.make(String(row.name)), number: row.version })

// The project life a row's source names: the project's name before the `open` instant.
const sourceProject = (source: Of<typeof Name>): Of<typeof ProjectName> | undefined => {
  const text = String(source)
  const at = text.indexOf('@')
  return at > 0 ? projectName(text.slice(0, at)) ?? undefined : undefined
}

const pendingNotice = (row: GuidanceRow, why: string): Of<typeof Rationale> =>
  Rationale.make(`The guidance store holds an unfinished ${row.kind}/${row.name} v${row.version} from ${row.source}; ${why}`)

// The project's commit lock: one row in its own lock store. A project holds it from its first
// guidance reservation through the mark Committed that follows its journal commit. A settlement
// that cannot take it is looking at a project that is mid-commit, not at a crashed reservation.
const COMMIT = 'commit'
const commitLockOf = (dir: string, name: ProjectName): string => lockPath(dir, name)

// One Pending row is settled from its source journal's events: Committed when the journal
// holds the acceptance, deleted when it does not.
const settlePendingRow = (
  store: GuidanceStore, row: GuidanceRow, events: readonly StoredEvent[],
): Effect.Effect<void, Refusal> => Effect.gen(function* () {
  const version = pendingVersion(row)
  const guidance = new Map(store.snapshot())
  for (const candidate of store.pending())
    if (candidate.source === row.source) guidance.set(guidanceKey(pendingVersion(candidate)), candidate.value)
  const folded = foldWithHistory(events, null, guidance)
  if (Result.isFailure(folded)) return yield* Effect.fail(folded.failure)
  const project = folded.success.state
  const proposal = project ? [...project.proposals.values()].find((candidate) => {
    const accepted = proposalVersion(candidate)
    return accepted !== undefined && accepted.kind === version.kind &&
      accepted.name === version.name && accepted.number === version.number
  }) : undefined
  const opening = events.find((event) => event.line === 'Project' && event.from === null)
  const openingVersion = project && opening && (version.kind === 'Role' || version.kind === 'Staffing') &&
    !proposal && (version.kind !== 'Role' || [...project.roles.work.values()].some((role) => String(role.key) === String(version.name)) ||
      String(project.roles.host.key) === String(version.name) || String(project.roles.pipeline.key) === String(version.name))
  const acceptedIn = proposal?.phase._tag === 'Accepted' ? proposal.phase.acceptedIn
    : openingVersion ? opening.number : undefined
  if (acceptedIn === undefined) {
    yield* store.discard(row)
    return
  }
  const event = events.find((candidate) => candidate.number === acceptedIn)
  if (!event) {
    yield* store.discard(row)
    return
  }
  yield* store.commit(row, acceptedIn, event.at)
})

// A project's own row is settled under its own commit lock, from a journal read taken after
// the lock: events read before it could miss an acceptance another process of this project
// committed in between.
const settleOwnRow = (
  journal: Journal, store: GuidanceStore, source: Of<typeof Name>, notices: Of<typeof Rationale>[],
): Effect.Effect<void> => Effect.gen(function* () {
  const dir = fileURLToPath(journal.directory)
  const path = commitLockOf(dir, journal.name)
  const taken = yield* Effect.result(acquireLock(path, COMMIT, dir))
  if (Result.isFailure(taken)) {
    notices.push(Rationale.make(`The guidance store could not take this project's commit lock, so its rows were left pending: ${taken.failure.why}`))
    return
  }
  // Held by this process's own submission, or by another: either way its row is in flight.
  if (!taken.success) return
  yield* Effect.ensuring(Effect.gen(function* () {
    const read = yield* Effect.result(journal.eventsAfter(ReadPosition.make(0)))
    if (Result.isFailure(read)) {
      notices.push(Rationale.make(`The guidance store could not read this project's journal, so its rows were left pending: ${read.failure.why}`))
      return
    }
    for (const row of store.pending())
      if (row.source === source) {
        const settled = yield* Effect.result(settlePendingRow(store, row, read.success))
        if (Result.isFailure(settled)) notices.push(pendingNotice(row, `it was left pending: ${settled.failure.why}`))
      }
  }), releaseLock(path, COMMIT, dir))
})

const discardGoneSource = (
  store: GuidanceStore, row: GuidanceRow, notices: Of<typeof Rationale>[],
): Effect.Effect<void> => Effect.gen(function* () {
  const discarded = yield* Effect.result(store.discard(row))
  if (Result.isFailure(discarded)) notices.push(pendingNotice(row, `it could not be deleted: ${discarded.failure.why}`))
})

// A row left by another project's crash is settled here too, so a project that never
// reopens cannot block the item's numbering. The source's commit lock is tried without
// waiting: a held lock means the row is in flight, so it is left untouched and unreported.
// Only with the lock held is the source journal read and the row marked or deleted.
const settleForeignRow = (
  journal: Journal, store: GuidanceStore, row: GuidanceRow, notices: Of<typeof Rationale>[],
): Effect.Effect<void> => Effect.gen(function* () {
  const dir = fileURLToPath(journal.directory)
  const name = sourceProject(row.source)
  if (name === undefined) {
    notices.push(pendingNotice(row, 'its source project cannot be read from that source, so it was left pending.'))
    return
  }
  // A source folder or journal that is gone has no commit to wait for.
  if (!existsSync(workArea(dir, name)) || !existsSync(dbPath(dir, name))) {
    yield* discardGoneSource(store, row, notices)
    return
  }
  const path = commitLockOf(dir, name)
  const taken = yield* Effect.result(acquireLock(path, COMMIT, dir))
  if (Result.isFailure(taken)) {
    notices.push(pendingNotice(row, `its commit lock could not be taken, so it was left pending: ${taken.failure.why}`))
    return
  }
  if (!taken.success) return
  yield* Effect.ensuring(settleHeldSource(journal, store, row, name, notices), releaseLock(path, COMMIT, dir))
})

// The source journal, read while its commit lock is held: a Pending row whose acceptance the
// journal does not hold cannot be committed by its owner while this settlement runs.
const settleHeldSource = (
  journal: Journal, store: GuidanceStore, row: GuidanceRow, name: ProjectName,
  notices: Of<typeof Rationale>[],
): Effect.Effect<void> => Effect.gen(function* () {
  const read = yield* Effect.result(Effect.scoped(Effect.gen(function* () {
    const source = yield* openProjectJournal(journal.directory, name, 'Read')
    return yield* source.eventsAfter(ReadPosition.make(0))
  })))
  if (Result.isFailure(read)) {
    notices.push(pendingNotice(row, `its journal is locked mid-commit or unreadable, so it was left pending: ${read.failure.why}`))
    return
  }
  // The source names one project life: `open at` must still be this journal's opening. A
  // reused project name is another life, so the old row's journal is gone.
  const sourceAt = String(row.source).slice(String(row.source).indexOf('@') + 1)
  const opened = read.success.find((event) => event.line === 'Project' && event.from === null)
  if (!opened || opened.at.toString() !== sourceAt) {
    yield* discardGoneSource(store, row, notices)
    return
  }
  const settled = yield* Effect.result(settlePendingRow(store, row, read.success))
  if (Result.isFailure(settled)) notices.push(pendingNotice(row, `it was left pending: ${settled.failure.why}`))
})

// Every Pending row is settled before any read, whichever project left it. Each source
// project's commit lock is tried without waiting, and the source journal read under that
// lock decides whether the row is marked Committed or deleted.
const settlePendingGuidance = (
  journal: Journal, source: Of<typeof Name> | undefined, notices: Of<typeof Rationale>[],
): Effect.Effect<void, Refusal> => Effect.gen(function* () {
  const store = journalGuidance(journal)
  if (source !== undefined && store.pending().some((row) => row.source === source))
    yield* settleOwnRow(journal, store, source, notices)
  for (const row of store.pending()) {
    if (source !== undefined && row.source === source) continue
    yield* settleForeignRow(journal, store, row, notices)
  }
})

// Every project follows the latest version of every item in the folder's shared store. Before
// a submission's read (and on the watcher/start hooks), a newer shared version lands as the
// same Project.apply the owner would get from a local acceptance; a Direction change reopens
// current and Done work, other items recheck nothing.
export const syncGuidance = (journal: Journal): Effect.Effect<GuidanceSync, Refusal> => Effect.gen(function* () {
  const notices: Of<typeof Rationale>[] = []
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  const source = guidanceSource(journal, events)
  yield* settlePendingGuidance(journal, source, notices)
  const snapshot = journalGuidance(journal).snapshot()
  const folded = foldWithHistory(events, null, snapshot)
  if (Result.isFailure(folded)) return yield* Effect.fail(folded.failure)
  const start = folded.success.state
  if (!start) return { status: 'Current', notices }
  const applied = new Set<string>()
  const addVersion = (version: Of<typeof Version>) => applied.add(guidanceKey(version))
  for (const proposal of start.proposals.values())
    if (proposal.phase._tag === 'Accepted') {
      const version = proposalVersion(proposal)
      if (version) addVersion(version)
    }
  for (const event of events)
    if (event.line === 'Project' && event.move === 'apply' && event.input._tag === 'Version')
      addVersion(event.input.version)
  const opened = events.find((event) => event.line === 'Project' && event.from === null)
  const sourceName = source === undefined ? undefined : String(source)
  const rows = journalGuidance(journal).list()
  const latest = new Map<string, GuidanceRow>()
  for (const row of rows) {
    const key = row.kind + '/' + row.name
    const current = latest.get(key)
    if (!current || row.version > current.version) latest.set(key, row)
  }
  let current = start
  let changed = false
  for (const row of latest.values()) {
    const version: Of<typeof Version> = { kind: row.kind, name: row.name, number: row.version }
    if (applied.has(guidanceKey(version))) continue
    if (sourceName !== undefined && String(row.source) === sourceName &&
        row.acceptedIn !== undefined && events.some((event) => event.number === row.acceptedIn)) continue
    if (opened !== undefined && row.acceptedAt.epochMilliseconds <= opened.at.epochMilliseconds) continue
    const move = { line: 'Project' as const, move: 'apply' as const, input: { _tag: 'Version' as const, version }, from: current.phase._tag }
    const committed = yield* commitProjectMove(journal, { _tag: 'Human' }, current.read, () => Result.succeed(move))
    current = committed.state
    changed = true
  }
  return { status: changed ? 'Synced' : 'Current', notices }
})

// A later project takes the folder's workflow from the shared store: its opening input must
// match the accepted roles and staffing, never bring a private copy.
const openingDiffers = (
  input: Of<typeof projectLine.null.moves.open.input>,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): string | undefined => {
  const roles = new Map<string, ProposalValue>()
  for (const { name, value } of latestGuidanceItems(guidance, 'Role'))
    if (value._tag === 'Role' && value.change._tag === 'Added') roles.set(String(name), value)
  const openingRoles = [input.roles.host, input.roles.pipeline, ...input.roles.work.values()]
  if (openingRoles.length !== roles.size) return 'The opening roles differ from the folder guidance.'
  for (const role of openingRoles) {
    const value: ProposalValue = {
      _tag: 'Role',
      change: {
        _tag: 'Added',
        name: role.name,
        icon: role.icon,
        ...role.responsibility.value,
      },
    }
    const stored = roles.get(String(role.key))
    if (!stored || !sameGuidanceValue(stored, value))
      return 'The opening roles differ from the folder guidance.'
  }
  const stored = latestGuidance(guidance, 'Staffing', Name.make('staffing'))
  const storedMember = stored && stored.value._tag === 'Staffing'
    ? stored.value.staff.get(input.staff.key) : undefined
  const compared = storedMember ? { ...input.staff, checks: storedMember.checks } : input.staff
  const plan = staffing.make({
    staff: new Map([[input.staff.key, compared]]),
    subscriptions: new Map([[input.subscription.key, input.subscription]]),
  })
  if (!stored || !sameGuidanceValue(stored.value, plan))
    return 'The opening staff differs from the folder guidance.'
  return undefined
}

export const submitChecked = (
  journal: Journal, request: Submission, options: { readonly settingsAtOnce?: boolean } = {},
): Effect.Effect<Committed, Refusal, Authority> =>
  Effect.gen(function* () {
    const authority = yield* (yield* Authority).actor
    const settingsOpen = options.settingsAtOnce === true && request.line === 'Proposal' &&
      request.move === 'open' && request.input.value._tag === 'Settings'
    const duty = request.line === 'Task' && request.move === 'open' && request.input._tag === 'Partition'
      ? 'Owner' : submissionParty(request)
    const party = typeof duty === 'string' ? duty : undefined
    // The bound host's pane also serves the work roles assigned to its staff.
    const authenticated: AuthenticatedActor = authority._tag === 'Host' && party !== 'Host'
      ? { _tag: 'Staff', session: authority.session } : authority
    if (!maySubmit(authenticated, party)) return yield* Effect.fail(wrongActor())
    const actor: StoredActor = authenticated._tag === 'Human' ? authenticated.actor
      : { _tag: 'Session', key: authenticated.session.key }
    // A reviewer's stop names the group head the credential is bound to: only that stop
    // ends the group's assignment. The fold derives the same head from the journal.
    const head = authenticated._tag === 'Review' && request.line === 'Task' && request.move === 'stopped' &&
      authenticated.key === request.key ? request.key : undefined
    const synced = (yield* syncGuidance(journal)).status
    const load = Effect.gen(function* () {
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const folded = foldWithHistory(events, null, journalGuidance(journal).snapshot())
      if (Result.isFailure(folded)) return yield* Effect.fail(folded.failure)
      return { ...folded.success, events }
    })
    // This project's commit lock is held from its first guidance reservation until the rows
    // it reserved are marked Committed. A settlement that cannot take it leaves those rows
    // alone, so a reservation and the journal acceptance that settles it are never split.
    const dir = fileURLToPath(journal.directory)
    const commitLock = commitLockOf(dir, journal.name)
    const submitted = yield* Effect.result(Effect.scoped(Effect.gen(function* () {
      yield* waitForLock(commitLock, COMMIT, dir)
      const loaded = yield* load
      if (request.read > (loaded.state ? loaded.state.read : ReadPosition.make(0)))
        return yield* Effect.fail(refuse('Stale', Rationale.make('That read is ahead of the journal.')))
      const prepared = yield* prepareSubmission(request, loaded.state, loaded.history, loaded.events)
      const source = guidanceSource(journal, loaded.events)
      const isOpen = request.line === 'Project' && request.move === 'open' && loaded.state === null
      const folderReadyForOpen = latestGuidanceItems(journalGuidance(journal).snapshot(), 'Direction').length > 0 &&
        latestGuidanceItems(journalGuidance(journal).snapshot(), 'Staffing').length > 0
      if (isOpen) {
        for (const name of projectNames(dir)) {
          if (name === journal.name) continue
          const onboarding = yield* Effect.result(Effect.scoped(Effect.gen(function* () {
            const other = yield* openProjectJournal(journal.directory, name, 'Read')
            const events = yield* other.eventsAfter(ReadPosition.make(0))
            const folded = foldWithHistory(events, null, journalGuidance(other).snapshot())
            return Result.isSuccess(folded) && folded.success.state?.phase._tag === 'Onboarding'
          })))
          if (Result.isSuccess(onboarding) && onboarding.success)
            return yield* Effect.fail(refuse('WrongMove', Rationale.make(
              `${dir} is onboarding in ${name}; open after it activates.`)))
        }
        if (folderReadyForOpen) {
          if (!prepared.projectOpen)
            return yield* Effect.fail(refuse('InvalidInput', Rationale.make('The opening input was not prepared.')))
          const differs = openingDiffers(prepared.projectOpen, journalGuidance(journal).snapshot())
          if (differs) return yield* Effect.fail(refuse('InvalidInput', Rationale.make(differs)))
        }
      }
      const openedAt = isOpen ? yield* DateTime.now : undefined
      const writeSource = source ?? (isOpen && openedAt ? Name.make(`${journal.name}@${openedAt.toString()}`) : undefined)
      if (loaded.state && source === undefined) return yield* Effect.fail(
        refuse('InvalidInput', Rationale.make('The project journal has no opening event.')))
      const opening = isOpen && !folderReadyForOpen && writeSource !== undefined && openedAt !== undefined
        ? yield* appendOpeningGuidance(journal, prepared.projectOpen!, writeSource, openedAt)
        : { versions: [], reserved: [] }
      const build = (_project: Projection, _events: readonly StoredEvent[], history: History) =>
        Result.flatMap(moveFor(_project, request, authenticated, history, prepared), (move) => {
          const moves = Array.isArray(move) ? move : [move]
          if (!settingsOpen || !_project || _project.phase._tag !== 'Started')
            return Result.succeed(moves)
          const open = moves[0]
          if (!open || open.line !== 'Proposal' || open.move !== 'open')
            return Result.succeed(moves)
          return Result.succeed([
            open,
            { line: 'Proposal', key: open.key, from: 'Drafting', move: 'accept', input: {} } as const,
            ...moves.slice(1),
          ])
        })
      const read = synced === 'Synced' ? loaded.state?.read ?? request.read : request.read
      const plannedGuidance = new Map(journalGuidance(journal).snapshot())
      for (const entry of opening.reserved) plannedGuidance.set(guidanceKey(entry.version), entry.row.value)
      const chainBatch = settingsOpen || (request.line === 'Project' && request.move === 'next')
      const preview = previewProjectMoves(journal, actor, read, build, head, plannedGuidance, chainBatch, openedAt)
        .pipe(Effect.tapError(() => discardGuidance(journal, opening.reserved)))
      const commit = Effect.flatMap(preview, (planned) => {
        return Effect.flatMap(load, ({ state, history }) => {
          if (!state) {
            if (openedAt === undefined) return Effect.fail(refuse('WrongMove', Rationale.make('Open the project first.')))
            return Effect.gen(function* () {
              const committed = yield* commitProjectMoves(journal, actor, read, build, head, plannedGuidance, chainBatch, openedAt)
                .pipe(Effect.tapError(() => discardGuidance(journal, opening.reserved)))
              yield* commitGuidance(journal, opening.reserved, committed)
              return committed
            })
          }
          if (!source) return Effect.fail(refuse('InvalidInput', Rationale.make('The project journal has no opening event.')))
          return Effect.gen(function* () {
            const accepted = yield* appendAcceptedGuidance(journal, state, history, planned, source)
              .pipe(Effect.tapError(() => discardGuidance(journal, opening.reserved)))
            const reserved = [...opening.reserved, ...accepted]
            const committed = yield* commitProjectMoves(journal, actor, read, build, head, plannedGuidance, chainBatch, openedAt)
              .pipe(Effect.tapError(() => discardGuidance(journal, reserved)))
            yield* commitGuidance(journal, reserved, committed)
            return committed
          })
        })
      })
      return yield* (yield* CommitSubmission)(request, actor, commit, preview)
    })))
    if (Result.isFailure(submitted)) {
      // A spent run's start is refused, but the run still raises Budget for its owner.
      if (submitted.failure.code === 'WrongMove' && request.line === 'Task' && request.move === 'next' &&
          Schema.is(taskLine.Sent.moves.next.submission.input)(request.input))
        yield* raiseSpentRoot(journal, request.key)
      return yield* Effect.fail(submitted.failure)
    }
    return submitted.success
  })

// The provider and other engine ports record the input of a specific line move.
export const recordObserved = (
  journal: Journal, actor: StoredActor, read: Of<typeof ReadPosition>, move: MoveInput,
): Effect.Effect<Committed, Refusal> => commitProjectMove(journal, actor, read, () => Result.succeed(move))
