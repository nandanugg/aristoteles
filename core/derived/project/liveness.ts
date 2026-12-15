// A staff member's liveness is derived from its latest session, the local record beside the
// journal, the journal's session acts, and the latest read-only runner observation. Nothing
// here is stored in the journal: the record is local time data and the answer is a derived
// view. Only a staff whose latest session is Live or Paused takes part; a Starting, Ended or
// missing session is the existing NoSession wait, not a liveness state.
//
// The order is fixed:
// 1. A same-machine Pane whose wait process is alive is Waiting { pid } (the staff is idle in
//    `work wait`, not stuck). A Thread may be remote, so it is judged by its thread, never by
//    a local pid check.
// 2. Once silence reaches the host wait, an Ended observation taken while or after the last
//    activity proves the pane/thread is Gone { since }. Unavailable, Running and Paused are
//    not proof of gone.
// 3. Once silence reaches the fixed three-minute heartbeat, the staff is Quiet { since }.
// 4. Otherwise the staff is Active { at } at its last activity.
//
// `since` is the last activity instant, where the silence began; `at` on Active is the same
// instant. A later activity record (any staff CLI act or ping) advances it and the next
// derivation recovers to Active (or Waiting) without any stored transition.
import { DateTime, Schema } from 'effect'
import {
  HostWait, Name, StaffKey, StaffSessionKey, Timestamp,
  guidanceOfProject, latestSessionOf, projectStaff, settingsOf,
  type Of, type Project, type ProposalValue, type StaffSession, type StoredEvent,
} from '../../schema/project.ts'

export const HEARTBEAT_MS = 180_000

// The local record's process id and the derived answer share this checked positive id.
export const ProcessId = Schema.Int.check(Schema.isGreaterThan(0)).pipe(Schema.brand('ProcessId'))
export type ProcessId = Of<typeof ProcessId>

// The latest read-only runner observation of a session's pane or thread. These are the
// runner's own ruled tags; Unknown/unreadable maps to Unavailable.
export const LivenessObservation = Schema.Union([
  Schema.TaggedStruct('Running', {}),
  Schema.TaggedStruct('Paused', {}),
  Schema.TaggedStruct('Ended', {}),
  Schema.TaggedStruct('Unavailable', {}),
])
export type LivenessObservation = Of<typeof LivenessObservation>

// A long-running `work wait` records its pid, or None when no wait process is idle.
export const LivenessWait = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Waiting', { pid: ProcessId, at: Timestamp }),
])
export type LivenessWait = Of<typeof LivenessWait>

// The local file's record, one per staff session, beside the journal. This is not a journal
// record and never bumps PROJECT_FORMAT.
export const LivenessRecord = Schema.Struct({
  staff: StaffKey,
  session: StaffSessionKey,
  at: Timestamp,
  wait: LivenessWait,
  observed: Schema.Union([
    Schema.TaggedStruct('None', {}),
    Schema.TaggedStruct('Present', { at: Timestamp, result: LivenessObservation }),
  ]),
})
export type LivenessRecord = Of<typeof LivenessRecord>

// The ruled liveness answer. Waiting carries the live wait pid; Active its last activity;
// Quiet and Gone the last activity instant where silence began.
export const StaffLiveness = Schema.Union([
  Schema.TaggedStruct('Waiting', { pid: ProcessId }),
  Schema.TaggedStruct('Active', { at: Timestamp }),
  Schema.TaggedStruct('Quiet', { since: Timestamp }),
  Schema.TaggedStruct('Gone', { since: Timestamp }),
])
export type StaffLiveness = Of<typeof StaffLiveness>

// One staff session's row, keyed by the staff and session it belongs to. Only the ruled
// fields `staff`, `session` and `state` are carried beside the ruled liveness answer.
export type StaffLivenessRow = Readonly<{
  readonly staff: Of<typeof StaffKey>
  readonly session: Of<typeof StaffSessionKey>
  readonly state: StaffLiveness
}>

type AddressedSession = Extract<StaffSession, { readonly _tag: 'Live' | 'Paused' }>

const addressed = (session: StaffSession | undefined): AddressedSession | undefined =>
  session?._tag === 'Live' || session?._tag === 'Paused' ? session : undefined

const timestamp = (milliseconds: number): Of<typeof Timestamp> => DateTime.makeUnsafe(milliseconds)

// The start of the session's current live span: its latest entry into Live (the Starting
// acknowledgment or a Paused resume), falling back to the reservation event.
const sessionStartAt = (events: readonly StoredEvent[], key: Of<typeof StaffSessionKey>): number | undefined => {
  let found: number | undefined
  for (const event of events) {
    if (event.line !== 'Session' || event.key !== key) continue
    const entersLive = (event.from === null && event.move === 'open') ||
      (event.from === 'Starting' && event.move === 'next') ||
      (event.from === 'Paused' && event.move === 'next' && event.input.observed._tag === 'Live')
    if (entersLive) found = event.at.epochMilliseconds
  }
  return found
}

// Any journal act committed by this session's actor is activity, alongside the local record's
// own heartbeat/ping timestamp.
const lastActAt = (events: readonly StoredEvent[], key: Of<typeof StaffSessionKey>): number | undefined => {
  let found: number | undefined
  for (const event of events) {
    if (event.actor._tag === 'Session' && event.actor.key === key)
      found = event.at.epochMilliseconds
  }
  return found
}

const recordFor = (
  records: ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord>,
  staff: Of<typeof StaffKey>, session: AddressedSession,
): LivenessRecord | undefined => {
  const record = records.get(session.key)
  return record !== undefined && record.staff === staff && record.session === session.key ? record : undefined
}

const livenessOf = (
  session: AddressedSession, record: LivenessRecord | undefined,
  events: readonly StoredEvent[], now: Of<typeof Timestamp>, hostWait: Of<typeof HostWait>,
  pidAlive: (pid: Of<typeof ProcessId>) => boolean,
): StaffLiveness => {
  let last = record?.at.epochMilliseconds
  const act = lastActAt(events, session.key)
  if (act !== undefined && (last === undefined || act > last)) last = act
  const start = sessionStartAt(events, session.key)
  if (start !== undefined && (last === undefined || start > last)) last = start
  // A session with no start event or record is treated as active now rather than warned.
  const lastAt = last ?? now.epochMilliseconds

  const wait = record?.wait
  if (wait?._tag === 'Waiting' && session.address._tag === 'Pane' && pidAlive(wait.pid))
    return { _tag: 'Waiting', pid: wait.pid }

  const elapsed = now.epochMilliseconds - lastAt
  const hostWaitMs = Number(hostWait) * 60_000
  const observation = record?.observed
  const gone = elapsed >= hostWaitMs && observation?._tag === 'Present' &&
    observation.result._tag === 'Ended' && observation.at.epochMilliseconds >= lastAt
  if (gone) return { _tag: 'Gone', since: timestamp(lastAt) }
  if (elapsed >= HEARTBEAT_MS) return { _tag: 'Quiet', since: timestamp(lastAt) }
  return { _tag: 'Active', at: timestamp(lastAt) }
}

// One staff member's liveness. Undefined when the staff's latest session is missing, Starting
// or Ended: that is NoSession, not liveness. `guidance` defaults to the fold's remembered
// snapshot; `pidAlive` is injected by the adapter and applies only to a local Pane.
export const staffLiveness = (
  project: Project, staff: Of<typeof StaffKey>, events: readonly StoredEvent[],
  records: ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord>, now: Of<typeof Timestamp>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  pidAlive: (pid: Of<typeof ProcessId>) => boolean = () => false,
): StaffLiveness | undefined => {
  const session = addressed(latestSessionOf(project, staff))
  if (session === undefined) return undefined
  const snapshot = guidance ?? guidanceOfProject(project)
  return livenessOf(session, recordFor(records, staff, session), events, now,
    settingsOf(project, snapshot).hostWait, pidAlive)
}

// Every staff in the project whose latest session is Live or Paused, in staffing order.
export const projectStaffLiveness = (
  project: Project, events: readonly StoredEvent[],
  records: ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord>, now: Of<typeof Timestamp>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  pidAlive: (pid: Of<typeof ProcessId>) => boolean = () => false,
): readonly StaffLivenessRow[] => {
  const snapshot = guidance ?? guidanceOfProject(project)
  return projectStaff(project, snapshot).flatMap((member): readonly StaffLivenessRow[] => {
    const session = addressed(latestSessionOf(project, member.key))
    if (session === undefined) return []
    const state = livenessOf(session, recordFor(records, member.key, session), events, now,
      settingsOf(project, snapshot).hostWait, pidAlive)
    return [{ staff: member.key, session: session.key, state }]
  })
}

// The rows the host is warned about: Quiet after the fixed heartbeat, Gone after the host
// wait when the runner proved the pane or thread ended. The page and the host wait read this
// same list.
export const notAnswering = (rows: readonly StaffLivenessRow[]): readonly StaffLivenessRow[] =>
  rows.filter(({ state }) => state._tag === 'Quiet' || state._tag === 'Gone')

export const hostWarnings = (
  project: Project, events: readonly StoredEvent[],
  records: ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord>, now: Of<typeof Timestamp>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  pidAlive: (pid: Of<typeof ProcessId>) => boolean = () => false,
): readonly StaffLivenessRow[] =>
  notAnswering(projectStaffLiveness(project, events, records, now, guidance, pidAlive))
