import { Result, Schema } from 'effect'
import {
  CompletedResult, Projection, Refusal, StoredEvents, Rationale, refuse, type Project, type StoredEvent,
} from '../../../core/schema/project.ts'
import { noHistory, type History } from '../../../core/state/history.ts'
import { foldWithHistory, readPosition } from '../../../core/state/project.ts'

const Snapshot = Schema.Struct({ project: Projection, history: Schema.Array(CompletedResult) })
const snapshotOf = Schema.decodeUnknownResult(Schema.Union([Projection, Snapshot]), { onExcessProperty: 'error' })
const decodeEvents = Schema.decodeUnknownResult(StoredEvents, { onExcessProperty: 'error' })
const invalidPayload = () => refuse('InvalidInput', Rationale.make('The page received an invalid project payload.'))
const decodedSnapshot = (payload: unknown): { project: Projection; history: History } | undefined => {
  const decoded = snapshotOf(payload)
  if (Result.isFailure(decoded)) return undefined
  const value = decoded.success
  if (value && typeof value === 'object' && 'project' in value)
    return { project: value.project, history: new Map(value.history.map((entry) => [entry.doneIn, entry])) }
  return { project: value as Projection, history: noHistory }
}

export interface PageProject {
  readonly current: () => Projection
  readonly history: () => History
  readonly replace: (state: Projection, history?: History) => Result.Result<Project, Refusal>
  readonly receive: (events: readonly StoredEvent[]) => Result.Result<Projection, Refusal>
}

export const openPageProject = (
  payload: unknown, changed: (state: Projection) => void,
): Result.Result<PageProject, Refusal> => {
  const snapshot = decodedSnapshot(payload)
  if (!snapshot) return Result.fail(invalidPayload())
  let state = snapshot.project
  let history = snapshot.history
  const receive = (events: readonly StoredEvent[]): Result.Result<Projection, Refusal> => {
    const after = readPosition(state)
    const fresh = events.filter((event) => event.number > after)
    if (fresh.length === 0) return Result.succeed(state)
    const next = foldWithHistory(fresh, state, history)
    if (Result.isSuccess(next)) {
      state = next.success.state
      history = next.success.history
      changed(state)
    }
    return Result.map(next, ({ state: folded }) => folded)
  }
  return Result.succeed({
    current: () => state, history: () => history, receive,
    replace: (fresh, nextHistory = noHistory) => {
      if (!fresh || (state && fresh.read < state.read)) return Result.fail(invalidPayload())
      if (!state || fresh.read > state.read) {
        state = fresh
        history = nextHistory
        changed(state)
      }
      return Result.succeed(state)
    },
  })
}

export const receiveProjectPayload = (page: PageProject, payload: unknown): Result.Result<Projection, Refusal> => {
  const events = decodeEvents(payload)
  return Result.isFailure(events) ? Result.fail(invalidPayload()) : page.receive(events.success)
}

export const replaceProjectSnapshot = (page: PageProject, payload: unknown): Result.Result<Project, Refusal> => {
  const snapshot = decodedSnapshot(payload)
  return snapshot ? page.replace(snapshot.project, snapshot.history) : Result.fail(invalidPayload())
}
