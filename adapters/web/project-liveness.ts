// The page server's liveness read and its best-effort runner observations. Nothing here
// writes the journal: records live beside it under .work/<name>/liveness and timestamps stay
// local. The route returns one encoded StaffLiveness per staff whose latest session is Live or
// Paused; a staff absent from the map has no live or paused session.
import { DateTime, Effect, Result, Schema } from 'effect'
import { readProjectWithHistory } from '../../core/actions/staff-session.ts'
import {
  projectStaffLiveness, StaffLiveness,
  type LivenessObservation, type LivenessRecord, type ProcessId, type StaffLivenessRow,
} from '../../core/derived/project/liveness.ts'
import {
  latestSessionOf, projectStaff, settingsOf,
  type Name, type Of, type Project, type ProjectName, type ProposalValue, type Refusal,
  type StaffKey, type StaffSession, type StaffSessionKey, type StoredEvent, type Timestamp,
} from '../../core/schema/project.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import {
  observationDue, probeLivenessSession, processAlive, readLiveness, readLivenessRecords,
  recordLivenessObservation,
} from '../live/liveness.ts'

type AddressedSession = Extract<StaffSession, { readonly _tag: 'Live' | 'Paused' }>

export type LivenessWatcherDependencies = Readonly<{
  readonly read: (
    dir: string, name: ProjectName, session: Of<typeof StaffSessionKey>,
  ) => LivenessRecord | null
  readonly probe: (
    dir: string, name: ProjectName, session: AddressedSession,
    env: Readonly<Record<string, string | undefined>>, at: Of<typeof Timestamp>,
  ) => Readonly<{ readonly at: Of<typeof Timestamp>; readonly result: LivenessObservation }>
  readonly record: (
    dir: string, name: ProjectName, staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>,
    result: LivenessObservation, at: Of<typeof Timestamp>,
  ) => LivenessRecord | null
}>

const encodeStaffLiveness = Schema.encodeSync(StaffLiveness)

// The wire shape: one checked liveness value per current staff key, with timestamps encoded
// as ISO strings through StaffLiveness's schema.
export const encodeLiveness = (rows: readonly StaffLivenessRow[]) => ({
  staff: Object.fromEntries(rows.map(({ staff, state }) => [String(staff), encodeStaffLiveness(state)])),
})

export const livenessReport = (
  project: Project, events: readonly StoredEvent[],
  records: ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord>,
  now: Of<typeof Timestamp>,
  guidance?: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  pidAlive: (pid: Of<typeof ProcessId>) => boolean = () => false,
) => encodeLiveness(projectStaffLiveness(project, events, records, now, guidance, pidAlive))

const noStore = { headers: { 'cache-control': 'no-store' } } as const

// GET /api/project/liveness: read one project's current liveness without writing the journal.
// Before the project is opened there are no staff sessions, so the map is empty.
export const projectLiveness = (
  journal: Journal, dir: string, name: ProjectName,
): Effect.Effect<Response, Refusal> =>
  Effect.gen(function* () {
    const loaded = yield* Effect.result(readProjectWithHistory(journal))
    if (Result.isFailure(loaded)) {
      if (loaded.failure.code === 'WrongMove' && loaded.failure.why.startsWith('Open the project first'))
        return Response.json({ staff: {} }, noStore)
      return yield* Effect.fail(loaded.failure)
    }
    const { project, events } = loaded.success
    const guidance = journalGuidance(journal).snapshot()
    const records = readLivenessRecords(dir, name)
    const now = yield* DateTime.now
    return Response.json(livenessReport(project, events, records, now, guidance, processAlive), noStore)
  })

const liveWatcher: LivenessWatcherDependencies = {
  read: readLiveness,
  probe: probeLivenessSession,
  record: recordLivenessObservation,
}

// Best-effort observation of each live or paused staff session's latest session. The host
// wait in minutes is passed to observationDue, which converts it to milliseconds and throttles
// runner probes so a 250ms server tick does not spawn t3/tmux each time.
export const observeLiveness = (
  dir: string, name: ProjectName, project: Project,
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  now: Of<typeof Timestamp>, vars: Readonly<Record<string, string | undefined>>,
  dependencies: Partial<LivenessWatcherDependencies> = {},
): void => {
  const read = dependencies.read ?? liveWatcher.read
  const probe = dependencies.probe ?? liveWatcher.probe
  const record = dependencies.record ?? liveWatcher.record
  const hostWait = settingsOf(project, guidance).hostWait
  for (const member of projectStaff(project, guidance)) {
    try {
      const latest = latestSessionOf(project, member.key)
      if (latest?._tag !== 'Live' && latest?._tag !== 'Paused') continue
      const current = read(dir, name, latest.key) ?? undefined
      if (!observationDue(current, now, hostWait)) continue
      const observed = probe(dir, name, latest, vars, now)
      record(dir, name, member.key, latest.key, observed.result, observed.at)
    } catch {
      // Liveness observation is best effort: one failed probe never aborts the watcher or
      // stops observations of the other staff.
    }
  }
}
