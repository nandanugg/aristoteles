// Unit tests of `RelayedActDraft` schema decoding, wire round-trip, `moveChangedIn`, and `moveProblem`.
import { expect, test } from 'bun:test'
import { Result, Schema } from 'effect'
import { RelayedActDraft, moveChangedIn, moveProblem } from './act.ts'
import { Project } from './records.ts'
import { EventNumber, StaffSessionKey, TokenCount } from './values.ts'

const decode = Schema.decodeUnknownResult(RelayedActDraft, { onExcessProperty: 'error' })
const sessionKey = 'session:' + '1'.repeat(32)
const missingSessionKey = StaffSessionKey.make('session:' + '2'.repeat(32))
const direct = { key: 'act:retry', words: 'Try the work again.', move: { _tag: 'TryAgain', task: 'task:sample' } } as const
const drop = { key: 'act:drop', words: 'Drop it.', move: { _tag: 'Drop', task: 'task:sample', why: 'Stopped.', found: { _tag: 'None' } } } as const
const partition = {
  why: 'Divide the work.', reviewFit: 'Both parts are small.', parts: [{
    task: 'task:child', name: 'Child', summary: { lead: 'Work its part.', points: ['Work its part.'] },
    brief: 'Work its part.', stage: 'Write', reviewer: 'role:pipeline',
    order: { _tag: 'Independent' }, why: 'Separate brief.',
    labels: [], artifact: { _tag: 'None' as const },
  }],
} as const
const split = {
  key: 'act:split', words: 'Split it.', move: { _tag: 'Split', task: 'task:parent', partition },
} as const
const usage = {
  key: 'act:usage', words: 'Record the token total.', move: { _tag: 'Usage', session: sessionKey, tokens: 420 },
} as const
const activationResume = {
  key: 'act:resume', words: 'Resume activation.', move: { _tag: 'Activation', step: 'Resume' },
} as const
const activationRelaunch = {
  key: 'act:relaunch', words: 'Relaunch activation.', move: { _tag: 'Activation', step: 'Relaunch' },
} as const
const activationRollback = {
  key: 'act:rollback', words: 'Roll back activation.', move: { _tag: 'Activation', step: 'Rollback' },
} as const
const risk = { _tag: 'Major', why: 'This changes the plan.' } as const

const projectWith = (
  phase: unknown,
  sessions: readonly unknown[] = [],
): Project => Schema.decodeUnknownSync(Project)({
  owner: { _tag: 'Human' },
  roles: {
    host: { key: 'role:host', name: 'host', icon: 'https://example.test/roles/host.svg' },
    pipeline: { key: 'role:pipeline', name: 'pipeline', icon: 'https://example.test/roles/pipeline.svg' },
    work: [],
    removed: [],
  },
  openedIn: 1,
  proposals: [],
  sessions,
  tasks: [],
  questions: [],
  acts: [],
  phase,
  changedIn: 5,
  read: 5,
})

const liveSessionRecord = {
  _tag: 'Live', key: sessionKey, staff: 'staff:worker', staffedIn: 1, startedIn: 2, changedIn: 3,
  address: { _tag: 'Pane', id: '%1' },
} as const
const pausedSessionRecord = {
  _tag: 'Paused', key: sessionKey, staff: 'staff:worker', staffedIn: 1, startedIn: 2, changedIn: 4,
  address: { _tag: 'Pane', id: '%1' }, usage: { _tag: 'NotReported' },
} as const
const endedSessionRecord = {
  _tag: 'Ended', key: sessionKey, staff: 'staff:worker', staffedIn: 1, startedIn: 2, changedIn: 4,
  usage: { _tag: 'NotReported' },
} as const

const onboardingPhase = { _tag: 'Onboarding' } as const
const activatingPhase = { _tag: 'Activating', approvedIn: 2, files: [], artifacts: [] } as const
const rollingBackPhase = { _tag: 'RollingBack', approvedIn: 2, files: [], artifacts: [], why: 'Stop activation.' } as const
const startedPhase = { _tag: 'Started', approvedIn: 2, startedIn: 3, files: [], artifacts: [] } as const

test('RelayedActDraft decodes valid TryAgain, Drop, and Split drafts without a risk field', () => {
  expect(Result.isSuccess(decode(direct))).toBe(true)
  expect(Result.isSuccess(decode(drop))).toBe(true)
  expect(Result.isSuccess(decode(split))).toBe(true)
})

test('RelayedActDraft refuses an excess risk property on the outer draft or nested ActMove', () => {
  expect(Result.isFailure(decode({ ...direct, risk }))).toBe(true)
  expect(Result.isFailure(decode({ ...drop, move: { ...drop.move, risk } }))).toBe(true)
  expect(Result.isFailure(decode({ ...split, move: { ...split.move, risk } }))).toBe(true)
})

test('encoding a decoded RelayedActDraft round-trips identically to its wire JSON shape', () => {
  const encodedDirect = Result.getOrThrow(decode(direct))
  const encodedDrop = Result.getOrThrow(decode(drop))
  const encodedSplit = Result.getOrThrow(decode(split))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDirect))).toBe(JSON.stringify(direct))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedDrop))).toBe(JSON.stringify(drop))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(encodedSplit))).toBe(JSON.stringify(split))
})

test('RelayedActDraft decodes a valid Usage draft', () => {
  expect(Result.isSuccess(decode(usage))).toBe(true)
})

test('RelayedActDraft refuses a Usage draft with a negative token count', () => {
  expect(Result.isFailure(decode({ ...usage, move: { ...usage.move, tokens: -1 } }))).toBe(true)
})

test('RelayedActDraft refuses a Usage draft with an excess property', () => {
  expect(Result.isFailure(decode({ ...usage, move: { ...usage.move, risk } }))).toBe(true)
})

test('encoding a decoded Usage RelayedActDraft round-trips identically to its wire JSON shape', () => {
  const decoded = Result.getOrThrow(decode(usage))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(decoded))).toBe(JSON.stringify(usage))
})

test('RelayedActDraft decodes valid Activation drafts for Resume, Relaunch, and Rollback', () => {
  expect(Result.isSuccess(decode(activationResume))).toBe(true)
  expect(Result.isSuccess(decode(activationRelaunch))).toBe(true)
  expect(Result.isSuccess(decode(activationRollback))).toBe(true)
})

test('RelayedActDraft refuses an Activation draft with an unknown step', () => {
  expect(Result.isFailure(decode({ ...activationResume, move: { _tag: 'Activation', step: 'Retry' } }))).toBe(true)
})

test('encoding a decoded Activation RelayedActDraft round-trips identically to its wire JSON shape', () => {
  const decoded = Result.getOrThrow(decode(activationResume))
  expect(JSON.stringify(Schema.encodeSync(RelayedActDraft)(decoded))).toBe(JSON.stringify(activationResume))
})

test('moveProblem refuses Usage when the named session does not exist', () => {
  const project = projectWith(startedPhase)
  expect(String(moveProblem(project, { _tag: 'Usage', session: missingSessionKey, tokens: TokenCount.make(10) })))
    .toBe('That session does not exist.')
})

test('moveProblem refuses Usage when the named session is Live', () => {
  const project = projectWith(startedPhase, [liveSessionRecord])
  expect(String(moveProblem(project, { _tag: 'Usage', session: StaffSessionKey.make(sessionKey), tokens: TokenCount.make(10) })))
    .toBe('Usage is recorded only for a Paused or Ended session.')
})

test('moveProblem accepts Usage when the named session is Paused', () => {
  const project = projectWith(startedPhase, [pausedSessionRecord])
  expect(moveProblem(project, { _tag: 'Usage', session: StaffSessionKey.make(sessionKey), tokens: TokenCount.make(10) }))
    .toBeUndefined()
})

test('moveProblem accepts Usage when the named session is Ended', () => {
  const project = projectWith(startedPhase, [endedSessionRecord])
  expect(moveProblem(project, { _tag: 'Usage', session: StaffSessionKey.make(sessionKey), tokens: TokenCount.make(10) }))
    .toBeUndefined()
})

test('moveProblem refuses Activation during Onboarding', () => {
  const project = projectWith(onboardingPhase)
  expect(String(moveProblem(project, { _tag: 'Activation', step: 'Resume' })))
    .toBe('Activation has not started yet.')
})

test('moveProblem accepts Activation Resume, Relaunch, and Rollback during Activating', () => {
  const project = projectWith(activatingPhase)
  expect(moveProblem(project, { _tag: 'Activation', step: 'Resume' })).toBeUndefined()
  expect(moveProblem(project, { _tag: 'Activation', step: 'Relaunch' })).toBeUndefined()
  expect(moveProblem(project, { _tag: 'Activation', step: 'Rollback' })).toBeUndefined()
})

test('moveProblem accepts Activation Resume, Relaunch, and Rollback during RollingBack', () => {
  const project = projectWith(rollingBackPhase)
  expect(moveProblem(project, { _tag: 'Activation', step: 'Resume' })).toBeUndefined()
  expect(moveProblem(project, { _tag: 'Activation', step: 'Relaunch' })).toBeUndefined()
  expect(moveProblem(project, { _tag: 'Activation', step: 'Rollback' })).toBeUndefined()
})

test('moveProblem accepts Activation Resume and Relaunch when Started', () => {
  const project = projectWith(startedPhase)
  expect(moveProblem(project, { _tag: 'Activation', step: 'Resume' })).toBeUndefined()
  expect(moveProblem(project, { _tag: 'Activation', step: 'Relaunch' })).toBeUndefined()
})

test('moveProblem refuses Activation Rollback when Started', () => {
  const project = projectWith(startedPhase)
  expect(String(moveProblem(project, { _tag: 'Activation', step: 'Rollback' })))
    .toBe('Activation already finished; rollback is only available during activation.')
})

test('moveChangedIn reads the session changedIn for Usage', () => {
  const project = projectWith(startedPhase, [endedSessionRecord])
  expect(moveChangedIn(project, { _tag: 'Usage', session: StaffSessionKey.make(sessionKey), tokens: TokenCount.make(10) }))
    .toBe(EventNumber.make(4))
})

test('moveChangedIn reads the project changedIn for Activation', () => {
  const project = projectWith(activatingPhase)
  expect(moveChangedIn(project, { _tag: 'Activation', step: 'Resume' }))
    .toBe(EventNumber.make(5))
})
