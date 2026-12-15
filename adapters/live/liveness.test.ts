import { afterEach, expect, test } from 'bun:test'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DateTime, Schema } from 'effect'
import { livenessArea, livenessPath } from '../../core/services/project.ts'
import {
  Address, HostWait, LiveSession, Name, ProjectName, Rationale, ReadPosition, StaffKey, StaffSessionKey,
  type Of, type StaffSession, type Timestamp,
} from '../../core/schema/project.ts'
import {
  ProcessId, clearLivenessWait, mapPaneObservation, mapThreadObservation, noteStaffActivity, observationDue,
  probeLivenessSession, processAlive, readLiveness, readLivenessRecords,
  recordLivenessObservation, removeLiveness, setLivenessWait,
  type LivenessRecord,
} from './liveness.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const projectRoot = () => {
  const root = mkdtempSync(join(tmpdir(), 'liveness-store-'))
  roots.push(root)
  return root
}
const name = ProjectName.make('test')
const staff = StaffKey.make('staff:worker')
const sessionKey = (letter: string) => StaffSessionKey.make('session:' + letter.repeat(32))
const at = (milliseconds: number): Of<typeof Timestamp> => DateTime.makeUnsafe(milliseconds)
const pid = ProcessId.make(4242)

const livePane = (key: Of<typeof StaffSessionKey>): Extract<StaffSession, { readonly _tag: 'Live' | 'Paused' }> =>
  Schema.decodeUnknownSync(LiveSession)({
    _tag: 'Live', key, staff, staffedIn: 1, startedIn: 1, changedIn: 1,
    address: { _tag: 'Pane', id: Address.Pane.make('%2') },
  })

test('noteStaffActivity writes one private JSON file for the session', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  const written = noteStaffActivity(dir, name, staff, key, at(1_000))
  expect(written).not.toBeNull()
  const path = livenessPath(dir, name, key)
  expect(path.startsWith(livenessArea(dir, name))).toBe(true)
  expect(statSync(path).mode & 0o777).toBe(0o600)
  expect(readdirSync(livenessArea(dir, name))).toEqual(['a'.repeat(32) + '.json'])
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
  expect(raw).toMatchObject({
    staff: String(staff), session: String(key),
    wait: { _tag: 'None' }, observed: { _tag: 'None' },
  })
  expect(typeof raw.at).toBe('string')
  expect(readLiveness(dir, name, key)).toMatchObject({
    staff, session: key, at: { epochMilliseconds: 1_000 },
    wait: { _tag: 'None' }, observed: { _tag: 'None' },
  })
})

test('each session keeps its own record and readLivenessRecords reads every valid file', () => {
  const dir = projectRoot()
  const first = sessionKey('a')
  const second = sessionKey('b')
  noteStaffActivity(dir, name, staff, first, at(1_000))
  noteStaffActivity(dir, name, staff, second, at(2_000))
  expect(readdirSync(livenessArea(dir, name))).toHaveLength(2)
  const records = readLivenessRecords(dir, name)
  expect([...records.keys()].sort()).toEqual([first, second])
  expect(records.get(first)?.at.epochMilliseconds).toBe(1_000)
  expect(records.get(second)?.at.epochMilliseconds).toBe(2_000)
})

test('malformed, foreign, non-JSON and temporary files are ignored safely', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  const area = livenessArea(dir, name)
  mkdirSync(area, { recursive: true, mode: 0o700 })
  writeFileSync(livenessPath(dir, name, key), '{not json', { mode: 0o600 })
  writeFileSync(join(area, 'b'.repeat(32) + '.json'), JSON.stringify({
    _tag: 'Staff' as string, staff, session: sessionKey('b'), at: 'nope',
  }), { mode: 0o600 })
  writeFileSync(join(area, 'notes.txt'), 'ignored')
  writeFileSync(join(area, '.' + 'c'.repeat(32) + '.json.123.tmp'), '{}')
  expect(readLiveness(dir, name, key)).toBeNull()
  expect(readLivenessRecords(dir, name).size).toBe(0)
  // A later activity rewrites the malformed session file whole.
  noteStaffActivity(dir, name, staff, key, at(5_000))
  expect(readLiveness(dir, name, key)?.at.epochMilliseconds).toBe(5_000)
})

test('noteStaffActivity touches at and keeps the wait and observation facts', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  recordLivenessObservation(dir, name, staff, key, { _tag: 'Ended' }, at(1_500))
  noteStaffActivity(dir, name, staff, key, at(3_000))
  setLivenessWait(dir, name, staff, key, pid, at(2_000))
  const record = noteStaffActivity(dir, name, staff, key, at(4_000))
  expect(record).toMatchObject({
    at: { epochMilliseconds: 4_000 },
    wait: { _tag: 'Waiting', pid },
    observed: { _tag: 'Present', result: { _tag: 'Ended' } },
  })
})

test('setLivenessWait and clearLivenessWait record and clear the idle wait pid', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  noteStaffActivity(dir, name, staff, key, at(1_000))
  const waiting = setLivenessWait(dir, name, staff, key, pid, at(2_000))
  expect(waiting?.wait).toEqual({ _tag: 'Waiting', pid, at: expect.anything() })
  expect(readLiveness(dir, name, key)?.wait).toMatchObject({
    _tag: 'Waiting', pid, at: { epochMilliseconds: 2_000 },
  })
  const cleared = clearLivenessWait(dir, name, staff, key)
  expect(cleared?.wait).toEqual({ _tag: 'None' })
  expect(readLiveness(dir, name, key)?.wait).toEqual({ _tag: 'None' })
})

test('recordLivenessObservation stores the latest observation without touching activity', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  noteStaffActivity(dir, name, staff, key, at(1_000))
  recordLivenessObservation(dir, name, staff, key, { _tag: 'Running' }, at(2_000))
  recordLivenessObservation(dir, name, staff, key, { _tag: 'Ended' }, at(3_000))
  const record = readLiveness(dir, name, key)
  expect(record?.at.epochMilliseconds).toBe(1_000)
  expect(record?.observed).toMatchObject({
    _tag: 'Present', at: { epochMilliseconds: 3_000 }, result: { _tag: 'Ended' },
  })
})

test('removeLiveness deletes a session record and a missing file is already clean', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  noteStaffActivity(dir, name, staff, key, at(1_000))
  expect(existsSync(livenessPath(dir, name, key))).toBe(true)
  removeLiveness(dir, name, key)
  expect(readLiveness(dir, name, key)).toBeNull()
  expect(existsSync(livenessPath(dir, name, key))).toBe(false)
  expect(() => removeLiveness(dir, name, key)).not.toThrow()
})

test('a write failure returns null without throwing or leaking a temp file', () => {
  const dir = projectRoot()
  const key = sessionKey('a')
  const area = livenessArea(dir, name)
  mkdirSync(area, { recursive: true, mode: 0o700 })
  mkdirSync(livenessPath(dir, name, key))
  expect(noteStaffActivity(dir, name, staff, key, at(1_000))).toBeNull()
  expect(readLiveness(dir, name, key)).toBeNull()
  expect(readdirSync(area)).toEqual(['a'.repeat(32) + '.json'])
})

test('observation mapping maps pane probe states and an injected probe is read-only', () => {
  expect(mapPaneObservation('live')).toEqual({ _tag: 'Running' })
  expect(mapPaneObservation('ended')).toEqual({ _tag: 'Ended' })
  expect(mapPaneObservation('unknown')).toEqual({ _tag: 'Unavailable' })
  const dir = projectRoot()
  const key = sessionKey('a')
  const observed = probeLivenessSession(dir, name, livePane(key), {}, at(7_000), () => ({ _tag: 'Ended' }))
  expect(observed).toEqual({ at: at(7_000), result: { _tag: 'Ended' } })
  expect(readLivenessRecords(dir, name).size).toBe(0)
})

test('observation mapping maps thread probe states to Ended, Running, Paused and Unavailable', () => {
  const thread = (status: 'running' | 'failed', activeRunId: string | null, error: string | null) => ({
    thread: {
      threadId: Address.Thread.make('thread-1'), status,
      activeRunId: activeRunId === null ? null : Name.make(activeRunId),
      pendingRequestCount: ReadPosition.make(0),
      settledAt: activeRunId === null ? new Date(0) : null,
      name: null, link: null,
    },
    error: error === null ? null : Rationale.make(error),
    messages: [],
  })
  expect(mapThreadObservation(null)).toEqual({ _tag: 'Unavailable' })
  expect(mapThreadObservation(thread('running', 'run:1', null))).toEqual({ _tag: 'Running' })
  expect(mapThreadObservation(thread('failed', null, null))).toEqual({ _tag: 'Ended' })
  expect(mapThreadObservation(thread('failed', null, 'provider usage limit reached'))).toEqual({ _tag: 'Paused' })
})

test('observationDue throttles probes until the host wait has passed twice', () => {
  const record: LivenessRecord = {
    staff, session: sessionKey('a'), at: at(0),
    wait: { _tag: 'None' }, observed: { _tag: 'None' },
  }
  const wait = HostWait.make(10)
  expect(observationDue(record, at(9 * 60_000), wait)).toBe(false)
  expect(observationDue(record, at(10 * 60_000), wait)).toBe(true)
  const observed: LivenessRecord = {
    ...record,
    observed: { _tag: 'Present', at: at(10 * 60_000), result: { _tag: 'Ended' } },
  }
  expect(observationDue(observed, at(15 * 60_000), wait)).toBe(false)
  expect(observationDue(observed, at(20 * 60_000), wait)).toBe(true)
})

test('processAlive recognizes the current process and rejects an invalid pid', () => {
  expect(processAlive(ProcessId.make(process.pid))).toBe(true)
  expect(processAlive(0)).toBe(false)
})
