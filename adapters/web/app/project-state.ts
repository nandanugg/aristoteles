import { DateTime, Result, Schema } from 'effect'
import {
  Name, Projection, ProposalValue, Refusal, rememberProjectGuidance, type Of, StoredEvents, Rationale, refuse, type StoredEvent,
} from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { continueFolded, continueFoldedWithGuidance, continuingBatch, foldWithHistory, readPosition, type Folded } from '../../../core/state/project.ts'

const GuidanceEntries = Schema.Array(Schema.Struct({ key: Name, value: ProposalValue }))
const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents, guidance: GuidanceEntries })
const snapshotOf = Schema.decodeUnknownResult(Snapshot, { onExcessProperty: 'error' })
const decodeEvents = Schema.decodeUnknownResult(StoredEvents, { onExcessProperty: 'error' })
const invalidPayload = () => refuse('InvalidInput', Rationale.make('The page received an invalid project payload.'))
// The page folds its own private continuation state. Every projection it hands out is a
// detached copy, so a consumer that changes what it was shown cannot change the state the
// next fold continues from.
const detached = <T>(value: T, seen: Map<object, unknown> = new Map()): T => {
  if (value === null || typeof value !== 'object') return value
  if (DateTime.isDateTime(value)) return value
  if (seen.has(value)) return seen.get(value) as T
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>()
    seen.set(value, copy)
    for (const [key, item] of value) copy.set(key, detached(item, seen))
    return copy as T
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (const item of value) copy.push(detached(item, seen))
    return copy as T
  }
  const copy: Record<string, unknown> = {}
  seen.set(value, copy)
  for (const [key, item] of Object.entries(value)) copy[key] = detached(item, seen)
  return copy as T
}
const view = <T>(value: T): T => detached(value)
// Only a fold built by decodedBase is a continuation origin. A Folded a caller assembles
// from a bare projection is not admitted, even if its shape is valid.
const snapshotBases = new WeakSet<Folded>()
// The journal events a snapshot or a continuation carries. They are the journal itself, so a
// derivation that needs an observation's time reads it here instead of copying a time into a
// session record.
const eventsFrom = new WeakMap<Folded, readonly StoredEvent[]>()
// The snapshot is the journal itself. The page folds the events it receives, so every
// past result it resolves comes from a Done event the fold has seen. A bare projection
// is not a continuation origin: only a journal snapshot can start or replace a page.
const decodedBase = (payload: unknown): Folded | undefined => {
  const decoded = snapshotOf(payload)
  if (Result.isFailure(decoded)) return undefined
  const folded = foldWithHistory(decoded.success.events, null, new Map(decoded.success.guidance.map(({ key, value }) => [key, value])))
  if (Result.isFailure(folded)) return undefined
  snapshotBases.add(folded.success)
  eventsFrom.set(folded.success, decoded.success.events)
  return folded.success
}

export interface PageProject {
  readonly current: () => Projection
  readonly history: () => History
  readonly events: () => readonly StoredEvent[]
  readonly replace: (fresh: Folded) => Result.Result<Projection, Refusal>
  readonly receive: (events: readonly StoredEvent[], guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>) => Result.Result<Projection, Refusal>
}

export const openPageProject = (
  payload: unknown, changed: (state: Projection) => void,
): Result.Result<PageProject, Refusal> => {
  const initial = decodedBase(payload)
  if (!initial) return Result.fail(invalidPayload())
  let folded = initial
  let seen = eventsFrom.get(initial) ?? []
  const shownState = (): Projection => {
    const copy = view(folded.state)
    if (copy) rememberProjectGuidance(copy, folded.history.guidance, folded.history.appliedIn)
    return copy
  }
  const replace = (fresh: Folded): Result.Result<Projection, Refusal> => {
    if (!snapshotBases.has(fresh)) return Result.fail(invalidPayload())
    const state = folded.state
    // An unopened snapshot reinstalls an unopened page, and an equal read may reinstall
    // the snapshot authoritatively. An older read never rewinds a page that has facts.
    if (state && (!fresh.state || fresh.state.read < state.read)) return Result.fail(invalidPayload())
    if (!state || (fresh.state && fresh.state.read >= state.read)) {
      folded = fresh
      seen = eventsFrom.get(fresh) ?? seen
      changed(shownState())
    }
    return Result.succeed(shownState())
  }
  const receive = (
    events: readonly StoredEvent[], guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  ): Result.Result<Projection, Refusal> => {
    const after = readPosition(folded.state)
    const fresh = continuingBatch(after, events)
    if (Result.isFailure(fresh)) return Result.fail(fresh.failure)
    if (fresh.success.length === 0) return Result.succeed(shownState())
    const next = guidance ? continueFoldedWithGuidance(fresh.success, folded, guidance)
      : continueFolded(fresh.success, folded)
    if (Result.isSuccess(next)) {
      folded = next.success
      seen = [...seen, ...fresh.success]
      changed(shownState())
    }
    return Result.map(next, ({ state }) => view(state))
  }
  return Result.succeed({
    current: () => shownState(), history: () => folded.history, events: () => seen, receive, replace,
  })
}

const EventBatch = Schema.Struct({
  events: StoredEvents,
  guidance: GuidanceEntries,
})
const decodeBatch = Schema.decodeUnknownResult(EventBatch, { onExcessProperty: 'error' })

// A batch is the journal events beside the shared-store values they may apply. A bare
// array is the older shape and folds against the page's current snapshot.
export const receiveProjectPayload = (page: PageProject, payload: unknown): Result.Result<Projection, Refusal> => {
  const batch = decodeBatch(payload)
  if (Result.isSuccess(batch)) return page.receive(batch.success.events,
    new Map(batch.success.guidance.map(({ key, value }) => [key, value])))
  // A bare event array continues the page's own folded snapshot; the opening snapshot still
  // requires its guidance map.
  const events = decodeEvents(payload)
  return Result.isFailure(events) ? Result.fail(invalidPayload()) : page.receive(events.success)
}

export const replaceProjectSnapshot = (page: PageProject, payload: unknown): Result.Result<Projection, Refusal> => {
  const fresh = decodedBase(payload)
  return fresh ? page.replace(fresh) : Result.fail(invalidPayload())
}
