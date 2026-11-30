import { Result, Schema } from 'effect'
import {
  Projection, Refusal, StoredEvents, Rationale, refuse, type Project, type StoredEvent,
} from '../../../core/schema/project.ts'
import type { History } from '../../../core/state/history.ts'
import { continueFolded, foldWithHistory, readPosition, type Folded } from '../../../core/state/project.ts'

const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents })
const snapshotOf = Schema.decodeUnknownResult(Snapshot, { onExcessProperty: 'error' })
const decodeEvents = Schema.decodeUnknownResult(StoredEvents, { onExcessProperty: 'error' })
const invalidPayload = () => refuse('InvalidInput', Rationale.make('The page received an invalid project payload.'))
// Only a fold built by decodedBase is a continuation origin. A Folded a caller assembles
// from a bare projection is not admitted, even if its shape is valid.
const snapshotBases = new WeakSet<Folded>()
// The snapshot is the journal itself. The page folds the events it receives, so every
// past result it resolves comes from a Done event the fold has seen. A bare projection
// is not a continuation origin: only a journal snapshot can start or replace a page.
const decodedBase = (payload: unknown): Folded | undefined => {
  const decoded = snapshotOf(payload)
  if (Result.isFailure(decoded)) return undefined
  const folded = foldWithHistory(decoded.success.events)
  if (Result.isFailure(folded)) return undefined
  snapshotBases.add(folded.success)
  return folded.success
}

export interface PageProject {
  readonly current: () => Projection
  readonly history: () => History
  readonly replace: (fresh: Folded) => Result.Result<Project, Refusal>
  readonly receive: (events: readonly StoredEvent[]) => Result.Result<Projection, Refusal>
}

export const openPageProject = (
  payload: unknown, changed: (state: Projection) => void,
): Result.Result<PageProject, Refusal> => {
  const initial = decodedBase(payload)
  if (!initial) return Result.fail(invalidPayload())
  let folded = initial
  const replace = (fresh: Folded): Result.Result<Project, Refusal> => {
    if (!snapshotBases.has(fresh) || !fresh.state) return Result.fail(invalidPayload())
    const state = folded.state
    if (state && fresh.state.read < state.read) return Result.fail(invalidPayload())
    if (!state || fresh.state.read > state.read) {
      folded = fresh
      changed(folded.state)
    }
    return Result.succeed(folded.state!)
  }
  const receive = (events: readonly StoredEvent[]): Result.Result<Projection, Refusal> => {
    const after = readPosition(folded.state)
    const fresh = events.filter((event) => event.number > after)
    if (fresh.length === 0) return Result.succeed(folded.state)
    const next = continueFolded(fresh, folded)
    if (Result.isSuccess(next)) {
      folded = next.success
      changed(folded.state)
    }
    return Result.map(next, ({ state }) => state)
  }
  return Result.succeed({
    current: () => folded.state, history: () => new Map(folded.history), receive, replace,
  })
}

export const receiveProjectPayload = (page: PageProject, payload: unknown): Result.Result<Projection, Refusal> => {
  const events = decodeEvents(payload)
  return Result.isFailure(events) ? Result.fail(invalidPayload()) : page.receive(events.success)
}

export const replaceProjectSnapshot = (page: PageProject, payload: unknown): Result.Result<Project, Refusal> => {
  const fresh = decodedBase(payload)
  return fresh ? page.replace(fresh) : Result.fail(invalidPayload())
}
