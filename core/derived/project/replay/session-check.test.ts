import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { join, resolve } from 'node:path'
import { observeSession, recordStaffCheck } from '../../../actions/staff-session.ts'
import { create, open, session, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { staffedIn } from '../../../schema/project.ts'
import { readTrace, registeredChecks } from './driver.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'sessionCheck'
const kinds = ['success', 'fault', 'mutant'] as const
const fixture = (kind: typeof kinds[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const checksAt = (state: Readonly<Record<string, unknown>>, phase: string): readonly number[] => {
  if (!(state.checks instanceof Map)) throw new Error('Expected a checks map')
  const found = [...state.checks].find(([key]) => {
    const value = JSON.parse(String(key)) as { readonly tag?: string }
    return value.tag === phase
  })
  if (!found || !Array.isArray(found[1])) throw new Error('Missing checks for ' + phase)
  return found[1] as readonly number[]
}

test('session check witnesses keep checks off Ended and only the mutant records there', () => {
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => fixture(kind).modelRevision)).size).toBe(1)
  const success = fixture('success').states.at(-1)!.state
  expect(success.refused).toBe(false)
  expect(checksAt(success, 'Live').length).toBeGreaterThan(0)
  expect(checksAt(success, 'Paused').length).toBeGreaterThan(0)
  expect(checksAt(success, 'Ended')).toEqual([])
  const fault = fixture('fault').states.at(-1)!.state
  expect(fault.refused).toBe(true)
  expect(checksAt(fault, 'Ended')).toEqual([])
  expect(checksAt(fixture('mutant').states.at(-1)!.state, 'Ended').length).toBeGreaterThan(0)
})

test('the engine records checks only on a Live or Paused session and dedupes them', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: session.address, staffedIn: staffedIn(opened.state),
    })
    const started = yield* recordStaffCheck(journal, live.state, session.key, { _tag: 'Answered' })
    expect(started?.event).toMatchObject({
      line: 'Session', key: session.key, from: 'Live', move: 'check', input: { check: { _tag: 'Answered' } },
    })
    const paused = yield* observeSession(journal, started!.state, session.key, 'Paused')
    const metered = yield* recordStaffCheck(journal, paused.state, session.key, { _tag: 'Metered' })
    expect(metered?.event).toMatchObject({
      line: 'Session', key: session.key, from: 'Paused', move: 'check', input: { check: { _tag: 'Metered' } },
    })
    expect(yield* recordStaffCheck(journal, metered!.state, session.key, { _tag: 'Metered' })).toBeNull()
    const ended = yield* observeSession(journal, metered!.state, session.key, 'Ended')
    const refused = yield* Effect.result(recordStaffCheck(journal, ended.state, session.key, { _tag: 'Stopped' }))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
  }))),
))
