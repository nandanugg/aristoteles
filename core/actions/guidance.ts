import { Effect, Result } from 'effect'
import {
  Version, guidanceKey, proposalItem, projectLine, roleOf, staffing,
  Name, Rationale, Timestamp, type Of, type Project, type Proposal, type ProposalKey, type Refusal, type StoredEvent,
} from '../schema/project.ts'
import { journalGuidance, sameGuidanceValue, type Committed, type GuidanceRow, type GuidanceStore, type Journal } from '../services/project.ts'
import { applyEvent, historyAfterEvent, historyBeforeEvent, withCompletion } from '../state/project.ts'
import type { History } from '../state/history.ts'

// The shared store records which project life accepted a version: its name plus the instant
// its `open` event recorded. Event numbers restart with each journal, so the folder (shared
// by every project there) and the bare name (reused after a delete) cannot identify one.
export const guidanceSource = (
  journal: Journal, events: readonly StoredEvent[],
): Of<typeof Name> | undefined => {
  const opened = events.find((event) => event.line === 'Project' && event.from === null)
  return opened ? Name.make(`${journal.name}@${opened.at.toString()}`) : undefined
}

// A row this action reserved before its journal commit. The journal either assigns the
// acceptance its event number or the row is discarded.
export type ReservedGuidance =
  | Readonly<{ _tag: 'Accepted'; row: GuidanceRow; version: Of<typeof Version>; proposal: Of<typeof ProposalKey> }>
  | Readonly<{ _tag: 'Open'; row: GuidanceRow; version: Of<typeof Version> }>

const valueOfProposal = (proposal: Proposal) => proposal.subject.value

// A first item version is 1; every later version is one past the basis it names.
const versionFor = (proposal: Proposal): Of<typeof Version> | undefined => {
  if (proposal.phase._tag !== 'Accepted') return undefined
  const item = proposalItem(proposal)
  return item ? { kind: item.kind, name: item.name, number: proposal.phase.number } : undefined
}

// A role edit is the next version of its role's one Role item, so the stored value
// is the whole Role Added value the item holds.
const storedValue = (project: Project, proposal: Proposal): Proposal['subject']['value'] | undefined => {
  const value = valueOfProposal(proposal)
  switch (value._tag) {
    case 'Contract': return undefined
    case 'Direction':
    case 'Staffing':
    case 'Settings': return value
    case 'Role': {
      const { change } = value
      switch (change._tag) {
        case 'Added':
        case 'Removed': return value
        case 'Edited': {
          const role = roleOf(project.roles, change.role)
          return role ? {
            _tag: 'Role',
            change: {
              _tag: 'Added',
              name: role.name,
              icon: change.icon,
              summary: change.summary,
              introduction: change.introduction,
              duties: change.duties,
            },
          } : undefined
        }
        default: {
          const _never: never = change
          return _never
        }
      }
    }
    default: {
      const _never: never = value
      return _never
    }
  }
}

const discardAll = (store: GuidanceStore, reserved: readonly ReservedGuidance[]): Effect.Effect<void, Refusal> =>
  Effect.forEach(reserved, ({ row }) => store.discard(row), { discard: true }).pipe(Effect.asVoid)

// Reserve every guidance version this batch's acceptances will publish. The reservation is
// visible to another project's stale check, but only a Committed row is read as guidance.
export const appendAcceptedGuidance = (
  journal: Journal, project: Project, history: History, events: readonly StoredEvent[],
  source: Of<typeof Name>,
): Effect.Effect<readonly ReservedGuidance[], Refusal> => Effect.gen(function* () {
  const store = journalGuidance(journal)
  const reserved: ReservedGuidance[] = []
  let state = project
  let next = history
  const guidance = new Map(history.guidance)
  const reserveAt = (
    input: Parameters<GuidanceStore['reserveAt']>[0], version: Parameters<GuidanceStore['reserveAt']>[1],
  ): Effect.Effect<GuidanceRow, Refusal> =>
    store.reserveAt(input, version).pipe(Effect.tapError(() => discardAll(store, reserved)))
  // The batch is applied in its own order so a later acceptance's numbering is checked; the
  // seeded history already carries the rows reserved earlier in this same batch.
  for (const event of events) {
    const before = historyBeforeEvent(next, event)
    const applied = applyEvent(state, event, { ...before, guidance })
    if (Result.isFailure(applied)) {
      yield* discardAll(store, reserved)
      return yield* Effect.fail(applied.failure)
    }
    state = applied.success
    next = historyAfterEvent(before, event, state)
    next = withCompletion(next, state, event)
    if (event.line !== 'Proposal') continue
    const proposal = state.proposals.get(event.key)
    if (proposal?.phase._tag !== 'Accepted' || proposal.phase.acceptedIn !== event.number) continue
    const version = versionFor(proposal)
    const value = storedValue(state, proposal)
    if (!version || !value) continue
    const row = yield* reserveAt({
      kind: version.kind, name: version.name, value, source, acceptedAt: event.at,
    }, version.number)
    guidance.set(guidanceKey(version), value)
    reserved.push({ _tag: 'Accepted', row, version, proposal: event.key })
  }
  return reserved
})

// Opening roles and staffing are guidance in force: opening the first project of a folder
// records them as the item's first shared version in the same journal transaction.
export const appendOpeningGuidance = (
  journal: Journal, input: Of<typeof projectLine.null.moves.open.input>,
  source: Of<typeof Name>, at: Of<typeof Timestamp>,
): Effect.Effect<Readonly<{ versions: readonly Of<typeof Version>[]; reserved: readonly ReservedGuidance[] }>, Refusal> =>
  Effect.gen(function* () {
    const store: GuidanceStore = journalGuidance(journal)
    const versions: Of<typeof Version>[] = []
    const reserved: ReservedGuidance[] = []
    const keep = (kind: Of<typeof Version>['kind'], name: Of<typeof Name>, value: Parameters<typeof sameGuidanceValue>[0]) =>
      Effect.gen(function* () {
        const latest = store.latest(kind, name)
        if (latest && sameGuidanceValue(latest.value, value)) {
          versions.push({ kind, name, number: latest.version })
          return
        }
        const row = yield* store.reserve({ kind, name, value, source, acceptedAt: at })
          .pipe(Effect.tapError(() => discardAll(store, reserved)))
        const version = { kind, name, number: row.version }
        versions.push(version)
        reserved.push({ _tag: 'Open', row, version })
      })
    const openingRoles = [
      input.roles.host, input.roles.pipeline, ...input.roles.work.values(),
    ]
    for (const role of openingRoles) {
      yield* keep('Role', Name.make(String(role.key)), {
        _tag: 'Role',
        change: {
          _tag: 'Added',
          name: role.name,
          icon: role.icon,
          summary: role.responsibility.value.summary,
          introduction: role.responsibility.value.introduction,
          duties: role.responsibility.value.duties,
        },
      })
    }
    const plan = staffing.make({ staff: new Map([[input.staff.key, input.staff]]),
      subscriptions: new Map([[input.subscription.key, input.subscription]]) })
    yield* keep('Staffing', Name.make('staffing'), plan)
    return { versions, reserved }
  })

const acceptedEvent = (
  committed: Committed, proposal: Of<typeof ProposalKey>,
): StoredEvent | undefined => [committed.event, ...committed.following].find((event) =>
  event.line === 'Proposal' && event.key === proposal &&
  (event.move === 'accept' || (event.from === 'Reviewing' && event.move === 'next')))

// Mark each reserved row Committed with the event number the journal commit actually
// assigned. A failure leaves the row Pending for the next sync to settle; the journal has
// already committed, so each problem is reported here rather than refusing the submission.
export const commitGuidance = (
  journal: Journal, reserved: readonly ReservedGuidance[], committed: Committed,
): Effect.Effect<readonly Of<typeof Rationale>[]> => Effect.gen(function* () {
  const store = journalGuidance(journal)
  const problems: Of<typeof Rationale>[] = []
  for (const entry of reserved) {
    const event = entry._tag === 'Open' ? committed.event : acceptedEvent(committed, entry.proposal)
    if (!event) {
      problems.push(Rationale.make(`The guidance row ${entry.version.kind}/${entry.version.name} v${entry.version.number} waits for its journal acceptance.`))
      continue
    }
    const marked = yield* Effect.result(store.commit(entry.row, event.number, event.at))
    if (Result.isFailure(marked))
      problems.push(Rationale.make(`The guidance row ${entry.version.kind}/${entry.version.name} v${entry.version.number} stays pending: ${marked.failure.why}`))
  }
  for (const problem of problems) process.stderr.write(`Guidance: ${String(problem)}\n`)
  return problems
})

export const discardGuidance = (
  journal: Journal, reserved: readonly ReservedGuidance[],
): Effect.Effect<void, Refusal> => discardAll(journalGuidance(journal), reserved)
