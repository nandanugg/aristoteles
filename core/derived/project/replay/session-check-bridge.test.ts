// Bridge for the registered `sessionCheck` model check: a staff check is allowed only
// on a Live or Paused session and never moves its phase. The mutant removes `lineGate`
// so an Ended session records a check; the real engine refuses it and catches the drift.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result } from 'effect'
import { recordObserved } from '../../../actions/project.ts'
import { observeSession, readOpenProject, recordStaffCheck } from '../../../actions/staff-session.ts'
import {
  ReadPosition, edge, sessionLine, staffCheckOrder, staffedIn,
  type Of, type Project, type StaffCheck,
} from '../../../schema/project.ts'
import { staffCheckFacts } from '../staff-rows.ts'
import { create, open, session, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'sessionCheck'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

type PhaseId = 1 | 2 | 3
type PhaseName = 'Live' | 'Paused' | 'Ended'

const phaseById: Readonly<Record<PhaseId, PhaseName>> = {
  1: 'Live',
  2: 'Paused',
  3: 'Ended',
}

const idByPhase: Readonly<Record<PhaseName, PhaseId>> = {
  Live: 1,
  Paused: 2,
  Ended: 3,
}

const toPhaseId = (value: Plain | null | undefined): PhaseId => {
  const id = integer(value)
  if (id === 1 || id === 2 || id === 3) return id
  throw new Error('Unexpected sessionCheck phase id: ' + String(id))
}

const checkForTag = (value: Plain | null | undefined): Of<typeof StaffCheck> => {
  const tag = integer(value)
  const member = staffCheckOrder[tag - 1]
  if (!member) throw new Error('Unexpected sessionCheck tag id: ' + String(tag))
  return member
}

type ModelState = {
  readonly phase: PhaseId
  readonly checks: Readonly<Record<PhaseId, readonly number[]>>
  readonly refused: boolean
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  const phase = toPhaseId(state.phase)
  if (typeof state.refused !== 'boolean') throw new Error('Expected boolean refused in sessionCheck state')
  const rawChecks = state.checks
  if (!(rawChecks instanceof Map)) throw new Error('Expected checks map in sessionCheck state')
  const tagsFor = (id: PhaseId): readonly number[] => {
    const entry = rawChecks.get(id)
    if (!Array.isArray(entry)) throw new Error('Missing checks entry for phase ' + id)
    return entry.map((item) => integer(item)).sort((a, b) => a - b)
  }
  return {
    phase,
    checks: { 1: tagsFor(1), 2: tagsFor(2), 3: tagsFor(3) },
    refused: state.refused,
  }
}

const sessionPhase = (project: Project): PhaseName => {
  const current = project.sessions.get(session.key)
  if (!current || (current._tag !== 'Live' && current._tag !== 'Paused' && current._tag !== 'Ended'))
    throw new Error('Expected session in Live, Paused, or Ended phase')
  return current._tag
}

test('sessionCheck witness fixtures share one registered model revision', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startSession(journal, opened.state, {
      key: session.key, staff: session.staff, address: session.address, staffedIn: staffedIn(opened.state),
    })
    let current: Project = live.state
    expectConsistent(current)

    const trace = fixture(kind)
    const acceptedByPhase: Readonly<Record<PhaseId, Set<number>>> = {
      1: new Set<number>(),
      2: new Set<number>(),
      3: new Set<number>(),
    }
    let refused = false
    let mutantDriftCaught = false

    const observe = (project: Project): ModelState => ({
      phase: idByPhase[sessionPhase(project)],
      checks: {
        1: [...acceptedByPhase[1]].sort((a, b) => a - b),
        2: [...acceptedByPhase[2]].sort((a, b) => a - b),
        3: [...acceptedByPhase[3]].sort((a, b) => a - b),
      },
      refused,
    })

    expect(observe(current)).toEqual(readModelState(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = readModelState(step.state)
      switch (step.action) {
        case '':
          current = yield* readOpenProject(journal)
          break
        case 'move': {
          const dest = phaseById[toPhaseId(picked(step.picks.dest))]
          const moved = yield* observeSession(journal, current, session.key, dest)
          current = moved.state
          expect(sessionPhase(current)).toBe(dest)
          break
        }
        case 'recordCheck': {
          const tag = integer(picked(step.picks.tag))
          const staffCheck = checkForTag(tag)
          const phaseBefore = sessionPhase(current)
          const eventsBefore = yield* journal.eventsAfter(ReadPosition.make(0))
          const hadCheckBefore = staffCheckFacts(current, eventsBefore, session.staff)
            .some(({ _tag }) => _tag === staffCheck._tag)

          const outcome = yield* Effect.result(recordStaffCheck(journal, current, session.key, staffCheck))
          if (Result.isSuccess(outcome)) {
            expect(edge(sessionLine, phaseBefore, 'check', phaseBefore)).toBe('Allowed')
            if (outcome.success !== null) {
              expect(outcome.success.event).toMatchObject({
                line: 'Session', key: session.key, from: phaseBefore, move: 'check', input: { check: staffCheck },
              })
              current = outcome.success.state
            }
            const eventsAfter = yield* journal.eventsAfter(ReadPosition.make(0))
            expect(sessionPhase(current)).toBe(phaseBefore)
            expect(staffCheckFacts(current, eventsAfter, session.staff).some(({ _tag }) => _tag === staffCheck._tag))
              .toBe(true)
            acceptedByPhase[idByPhase[phaseBefore]].add(tag)
          } else {
            expect(outcome.failure.code).toBe('WrongMove')
            expect(edge(sessionLine, phaseBefore, 'check', phaseBefore)).toBe('Blocked')
            // Even a direct fold write against the ended session is refused.
            const raw = yield* Effect.result(recordObserved(journal, { _tag: 'Human' }, current.read, {
              line: 'Session', key: session.key, from: 'Live', move: 'check', input: { check: staffCheck },
            }))
            expect(Result.isFailure(raw) && raw.failure.code).toBe('WrongMove')
            current = yield* readOpenProject(journal)
            const eventsAfter = yield* journal.eventsAfter(ReadPosition.make(0))
            expect(eventsAfter.length).toBe(eventsBefore.length)
            expect(sessionPhase(current)).toBe(phaseBefore)
            if (!hadCheckBefore) {
              expect(staffCheckFacts(current, eventsAfter, session.staff).some(({ _tag }) => _tag === staffCheck._tag))
                .toBe(false)
            }
            refused = true
          }

          if (kind === 'mutant' && phaseBefore === 'Ended') {
            const actual = observe(current)
            expect(expected.refused).toBe(false)
            expect(expected.checks[3]).toEqual([tag])
            expect(actual.refused).toBe(true)
            expect(actual.checks[3]).toEqual([])
            expect(actual).not.toEqual(expected)
            mutantDriftCaught = true
          }
          break
        }
        default:
          throw new Error('Unknown sessionCheck action: ' + step.action)
      }

      expectConsistent(current)
      if (mutantDriftCaught) break
      expect(observe(current)).toEqual(expected)
    }

    const finalEvents = yield* journal.eventsAfter(ReadPosition.make(0))
    const checkEvents = finalEvents.filter((event) => event.line === 'Session' && event.move === 'check')
    expect(checkEvents.every((event) => event.from === 'Live' || event.from === 'Paused')).toBe(true)

    if (kind === 'success') {
      const finalState = observe(current)
      expect(finalState.refused).toBe(false)
      expect(finalState.checks[1].length).toBeGreaterThan(0)
      expect(finalState.checks[2].length).toBeGreaterThan(0)
      expect(finalState.checks[3]).toEqual([])
    }
    if (kind === 'fault') {
      const finalState = observe(current)
      expect(finalState.refused).toBe(true)
      expect(finalState.checks[3]).toEqual([])
    }
    if (kind === 'mutant') {
      expect(mutantDriftCaught).toBe(true)
    }
  }))),
))
