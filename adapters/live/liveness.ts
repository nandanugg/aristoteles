// The liveness record beside the journal and the read-only runner observation it caches.
// One private JSON file per staff session lives under .work/<name>/liveness; nothing here is
// journaled and no journal format version changes. Every read and write is best effort: a
// liveness failure never refuses a CLI act or crashes the page server. No secrets are logged.
import { randomBytes } from 'node:crypto'
import {
  chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { DateTime, Schema } from 'effect'
import {
  LivenessObservation, LivenessRecord, ProcessId,
} from '../../core/derived/project/liveness.ts'
import { currentHost, livenessArea, livenessPath } from '../../core/services/project.ts'
import {
  HostWait, Runner,
  type Of, type ProjectName, type StaffKey, type StaffSession, type StaffSessionKey, type Timestamp,
} from '../../core/schema/project.ts'
import { observeBootstrap, paneObserved } from './bootstrap.ts'
import { resolveT3, t3Ended, t3ThreadShow, t3UsageLimited } from './t3-contract.ts'

export {
  HEARTBEAT_MS, LivenessObservation, LivenessRecord, LivenessWait, ProcessId, StaffLiveness,
} from '../../core/derived/project/liveness.ts'

type AddressedSession = Extract<StaffSession, { readonly _tag: 'Live' | 'Paused' }>

const decodeRecord = Schema.decodeUnknownSync(LivenessRecord, { onExcessProperty: 'error' })
const encodeRecord = Schema.encodeSync(LivenessRecord)
const now = (): Of<typeof Timestamp> => DateTime.makeUnsafe(Date.now())

const sessionSuffix = (key: Of<typeof StaffSessionKey>): string => {
  const text = String(key)
  return text.startsWith('session:') ? text.slice('session:'.length) : text
}

const plainArea = (dir: string, name: ProjectName): string => {
  const area = livenessArea(dir, name)
  mkdirSync(area, { recursive: true, mode: 0o700 })
  const stats = lstatSync(area)
  if (!stats.isDirectory() || stats.isSymbolicLink())
    throw new Error('The liveness area must be a plain directory.')
  return area
}

const readFileSafe = (path: string): string | null => {
  try {
    const stats = lstatSync(path)
    if (!stats.isFile() || stats.isSymbolicLink()) return null
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

const readRecordAt = (path: string, session: Of<typeof StaffSessionKey>): LivenessRecord | null => {
  const text = readFileSafe(path)
  if (text === null) return null
  try {
    const record = decodeRecord(JSON.parse(text))
    return record.session === session ? record : null
  } catch {
    return null
  }
}

// Read one session's record; unreadable, malformed or mismatched files are treated as absent.
export const readLiveness = (
  dir: string, name: ProjectName, session: Of<typeof StaffSessionKey>,
): LivenessRecord | null => {
  try {
    return readRecordAt(livenessPath(dir, name, session), session)
  } catch {
    return null
  }
}

// Read every valid session record, ignoring temp files, non-json files, symlinks and files
// whose content does not match their session filename.
export const readLivenessRecords = (
  dir: string, name: ProjectName,
): ReadonlyMap<Of<typeof StaffSessionKey>, LivenessRecord> => {
  const records = new Map<Of<typeof StaffSessionKey>, LivenessRecord>()
  try {
    const area = livenessArea(dir, name)
    const stats = lstatSync(area)
    if (!stats.isDirectory() || stats.isSymbolicLink()) return records
    for (const file of readdirSync(area)) {
      if (!file.endsWith('.json') || file.startsWith('.')) continue
      const path = join(area, file)
      const text = readFileSafe(path)
      if (text === null) continue
      try {
        const record = decodeRecord(JSON.parse(text))
        if (sessionSuffix(record.session) + '.json' !== file) continue
        records.set(record.session, record)
      } catch {
        // A malformed record is best-effort ignored; the next activity rewrites it whole.
      }
    }
  } catch {
    // A missing or unreadable area simply has no records.
  }
  return records
}

const currentRecord = (
  dir: string, name: ProjectName, staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>,
): LivenessRecord | null => {
  const record = readLiveness(dir, name, session)
  return record !== null && record.staff === staff && record.session === session ? record : null
}

const baseRecord = (
  staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>, at: Of<typeof Timestamp>,
): LivenessRecord => ({
  staff, session, at,
  wait: { _tag: 'None' },
  observed: { _tag: 'None' },
})

const writeRecord = (
  dir: string, name: ProjectName, record: LivenessRecord,
): LivenessRecord | null => {
  let pending: string | undefined
  try {
    const area = plainArea(dir, name)
    const path = livenessPath(dir, name, record.session)
    pending = join(area, '.' + basename(path) + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp')
    writeFileSync(pending, JSON.stringify(encodeRecord(record)), { flag: 'wx', mode: 0o600 })
    chmodSync(pending, 0o600)
    renameSync(pending, path)
    pending = undefined
    return record
  } catch {
    if (pending !== undefined) {
      try { unlinkSync(pending) } catch { /* best effort */ }
    }
    return null
  }
}

// Any `work` CLI act by a staff member or its ping touches `at`. Existing wait and observation
// facts are kept; the timestamp never moves backwards.
export const noteStaffActivity = (
  dir: string, name: ProjectName, staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>,
  at: Of<typeof Timestamp> = now(),
): LivenessRecord | null => {
  try {
    const existing = currentRecord(dir, name, staff, session)
    if (existing === null) return writeRecord(dir, name, baseRecord(staff, session, at))
    const touched = at.epochMilliseconds >= existing.at.epochMilliseconds ? at : existing.at
    return writeRecord(dir, name, { ...existing, at: touched })
  } catch {
    return null
  }
}

// The long-running `work wait` records its pid (and that wait's start) while idle.
export const setLivenessWait = (
  dir: string, name: ProjectName, staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>,
  pid: Of<typeof ProcessId>, at: Of<typeof Timestamp> = now(),
): LivenessRecord | null => {
  try {
    const existing = currentRecord(dir, name, staff, session) ?? baseRecord(staff, session, at)
    const touched = at.epochMilliseconds >= existing.at.epochMilliseconds ? at : existing.at
    return writeRecord(dir, name, {
      ...existing, at: touched,
      wait: { _tag: 'Waiting', pid, at },
    })
  } catch {
    return null
  }
}

// Clearing the wait leaves the rest of the record intact; no file is created just to clear.
export const clearLivenessWait = (
  dir: string, name: ProjectName, staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>,
): LivenessRecord | null => {
  try {
    const existing = currentRecord(dir, name, staff, session)
    if (existing === null) return null
    return writeRecord(dir, name, { ...existing, wait: { _tag: 'None' } })
  } catch {
    return null
  }
}

// Record the latest read-only runner observation without treating the probe itself as activity.
export const recordLivenessObservation = (
  dir: string, name: ProjectName, staff: Of<typeof StaffKey>, session: Of<typeof StaffSessionKey>,
  result: Of<typeof LivenessObservation>, at: Of<typeof Timestamp> = now(),
): LivenessRecord | null => {
  try {
    const existing = currentRecord(dir, name, staff, session) ?? baseRecord(staff, session, at)
    return writeRecord(dir, name, {
      ...existing,
      observed: { _tag: 'Present', at, result },
    })
  } catch {
    return null
  }
}

// Session end removes its liveness file; a missing or unreadable file is already clean.
export const removeLiveness = (
  dir: string, name: ProjectName, session: Of<typeof StaffSessionKey>,
): void => {
  try {
    unlinkSync(livenessPath(dir, name, session))
  } catch {
    // Best effort: the next session file starts fresh under its own session key.
  }
}

// A runner probe is due only after the host wait has passed with no activity and the cached
// observation is none or at least as old as the host wait. A fast watcher tick calls this
// before spawning tmux or t3, so it never probes on every tick.
export const observationDue = (
  record: LivenessRecord | undefined,
  at: Of<typeof Timestamp>,
  hostWait: Of<typeof HostWait>,
): boolean => {
  if (record === undefined) return false
  const waitMs = Number(hostWait) * 60_000
  if (at.epochMilliseconds - record.at.epochMilliseconds < waitMs) return false
  return record.observed._tag === 'None' ||
    at.epochMilliseconds - record.observed.at.epochMilliseconds >= waitMs
}

export const mapPaneObservation = (
  observed: 'live' | 'ended' | 'unknown',
): Of<typeof LivenessObservation> => observed === 'live'
  ? { _tag: 'Running' }
  : observed === 'ended' ? { _tag: 'Ended' } : { _tag: 'Unavailable' }

export const mapThreadObservation = (
  shown: ReturnType<typeof t3ThreadShow>,
): Of<typeof LivenessObservation> => {
  if (shown === null) return { _tag: 'Unavailable' }
  if (t3UsageLimited(shown.error, shown.thread.status, shown.thread.activeRunId)) return { _tag: 'Paused' }
  return t3Ended(shown.thread) ? { _tag: 'Ended' } : { _tag: 'Running' }
}

const hostPane = (dir: string, name: ProjectName, session: AddressedSession): Extract<Of<typeof Runner>, { _tag: 'Pane' }> | null => {
  const text = readFileSafe(currentHost(dir, name))
  if (text === null) return null
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null || !('key' in value) || !('address' in value)) return null
    const found = value as Readonly<{ key?: unknown; address?: unknown }>
    if (found.key !== session.key || !Schema.is(Runner)(found.address) || found.address._tag !== 'Pane') return null
    return found.address
  } catch {
    return null
  }
}

const probePane = (dir: string, name: ProjectName, session: AddressedSession): Of<typeof LivenessObservation> => {
  try {
    const host = hostPane(dir, name, session)
    if (host !== null) return mapPaneObservation(paneObserved(String(host.id)))
    return mapPaneObservation(observeBootstrap(resolve(dir), sessionSuffix(session.key)))
  } catch {
    return { _tag: 'Unavailable' }
  }
}

const probeThread = (
  dir: string, session: AddressedSession, env: Readonly<Record<string, string | undefined>>,
): Of<typeof LivenessObservation> => {
  if (session.address._tag !== 'Thread') return { _tag: 'Unavailable' }
  const binary = resolveT3(env)
  if (binary === undefined) return { _tag: 'Unavailable' }
  try {
    const shown = t3ThreadShow(binary, resolve(dir), String(session.address.thread), env)
    return mapThreadObservation(shown)
  } catch {
    return { _tag: 'Unavailable' }
  }
}

// Read-only observation of one live or paused session's pane or thread. It never writes the
// journal, takes no lock, and is injectable in tests through `probe`.
export const probeLivenessSession = (
  dir: string, name: ProjectName, session: AddressedSession,
  env: Readonly<Record<string, string | undefined>> = process.env,
  at: Of<typeof Timestamp> = now(),
  probe?: (session: AddressedSession) => Of<typeof LivenessObservation>,
): Readonly<{ readonly at: Of<typeof Timestamp>; readonly result: Of<typeof LivenessObservation> }> => {
  let result: Of<typeof LivenessObservation>
  try {
    result = probe !== undefined ? probe(session) : session.address._tag === 'Pane'
      ? probePane(dir, name, session) : probeThread(dir, session, env)
  } catch {
    result = { _tag: 'Unavailable' }
  }
  return { at, result }
}

// A local pid is alive while the kernel accepts a signal and the process is not a zombie,
// following the same /proc stat pattern as the project lock store. Callers pass this only for
// a same-machine pane; a remote T3 thread is judged by its thread.
const processState = (pid: number): string | null => {
  let stats: string
  try {
    stats = readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return null
  }
  const close = stats.lastIndexOf(')')
  if (close < 0) return null
  const fields = stats.slice(close + 2).trim().split(/\s+/u)
  return fields[0] ?? ''
}

export const processAlive = (pid: Of<typeof ProcessId> | number): boolean => {
  const value = Number(pid)
  if (!Number.isSafeInteger(value) || value <= 0) return false
  const state = processState(value)
  if (state !== null) return state !== 'Z' && state !== 'X' && state !== 'x'
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    return !(error instanceof Error && 'code' in error && error.code === 'ESRCH')
  }
}
