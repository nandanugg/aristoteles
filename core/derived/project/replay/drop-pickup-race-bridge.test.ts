// Real engine bridge for registered model check `dropPickupRace`:
// dropping a Sent task closes it immediately with no following moves, and a racing
// Task.next pickup at the pre-drop read position is refused (`Stale`, and `WrongMove` at
// the post-drop read). Conversely, if pickup wins from Sent -> Working, a racing Sent.drop
// at the pre-pickup read is refused (`Stale`). The mutant drops `checksReadAndPhase` and
// admits a racing pickup onto a Dropped task; the real engine refuses that step and
// diverges from the mutant trace.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, send } from '../../../../src/store/task.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { Direction, ReadPosition, TaskKey, type StoredEvent } from '../../../schema/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'dropPickupRace'
const kinds = ['success', 'fault', 'mutant'] as const
const taskKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type TaskState = 'Sent' | 'Working' | 'Dropped'
type JournalEntry = 'Pickup' | 'Close'
type Observation = 'DropStale' | 'PickupStale' | 'PickupWrongMove'
type Shot = {
  readonly task: TaskState
  readonly changedIn: number
  readonly journal: readonly JournalEntry[]
  readonly saw: readonly Observation[]
  readonly racedPickup: boolean
}

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const expectString = (value: Plain | undefined, label: string): string => {
  if (typeof value === 'string') return value
  throw new Error('Expected string for ' + label)
}

const decodeJournalEntry = (entry: Plain): JournalEntry => {
  if (entry === 'Pickup' || entry === 'Close') return entry
  throw new Error('Unexpected dropPickupRace journal entry: ' + JSON.stringify(entry))
}

const decodeObservation = (entry: Plain): Observation => {
  if (entry === 'DropStale' || entry === 'PickupStale' || entry === 'PickupWrongMove') return entry
  throw new Error('Unexpected dropPickupRace observation: ' + JSON.stringify(entry))
}

const decodeShot = (raw: Readonly<Record<string, Plain>>): Shot => {
  const task = expectString(raw.task, 'task')
  if (task !== 'Sent' && task !== 'Working' && task !== 'Dropped')
    throw new Error('Unexpected task state: ' + task)
  if (!Array.isArray(raw.journal)) throw new Error('Expected journal array')
  if (!Array.isArray(raw.saw)) throw new Error('Expected saw array')
  if (typeof raw.racedPickup !== 'boolean') throw new Error('Expected boolean racedPickup')
  return {
    task,
    changedIn: integer(raw.changedIn),
    journal: raw.journal.map(decodeJournalEntry),
    saw: raw.saw.map(decodeObservation),
    racedPickup: raw.racedPickup,
  }
}

const nameOf = (event: StoredEvent): JournalEntry => {
  if (event.line === 'Task' && event.key === taskKey) {
    if (event.from === 'Sent' && event.move === 'next') return 'Pickup'
    if (event.from === 'Sent' && event.move === 'drop') return 'Close'
  }
  throw new Error('Unexpected event appended after Sent: ' + event.line + ':' + String(event.from) + ':' + event.move)
}

test('dropPickupRace is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => traceOf(kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test('dropPickupRace witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf(kind)
    const initial = decodeShot(trace.states[0]!.state)
    const selected = Schema.decodeUnknownSync(Direction)({
      ...direction,
      standards: [],
      ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
    })
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state, selected)
    let current = (yield* send(journal, active.read, taskKey)).state
    const sentRead = ReadPosition.make(current.read)
    const saw = new Set<Observation>()
    let caughtMutantDrift = false

    const observe = () => Effect.promise(async (): Promise<Shot> => {
      const project = await Effect.runPromise(readOpenProject(journal))
      const task = project.tasks.get(taskKey)
      if (!task) throw new Error('Missing tracked task')
      const phase = task.phase._tag
      if (phase !== 'Sent' && phase !== 'Working' && phase !== 'Dropped')
        throw new Error('Unexpected task phase: ' + phase)
      const events = await Effect.runPromise(journal.eventsAfter(sentRead))
      return {
        task: phase,
        changedIn: Number(task.changedIn) - Number(sentRead),
        journal: events.map(nameOf),
        saw: [...saw].sort(),
        racedPickup: false,
      }
    })

    expectConsistent(current)
    expect(yield* observe()).toEqual(initial)

    for (const step of trace.states.slice(1)) {
      const expected = decodeShot(step.state)
      const beforeRead = current.read

      switch (step.action) {
        case '':
          break
        case 'drop': {
          const outcome = yield* Effect.result(ownerInput(journal, {
            line: 'Task', key: taskKey, read: sentRead, move: 'drop',
            input: { why: 'No executor picked it up.' },
          }))
          if (Result.isSuccess(outcome)) {
            expect(outcome.success.following).toEqual([])
            current = outcome.success.state
          } else {
            expect(outcome.failure.code).toBe('Stale')
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
            saw.add('DropStale')
          }
          break
        }
        case 'pickup': {
          const basis = expectString(picked(step.picks.basis) ?? undefined, 'basis')
          if (basis !== 'PreRace' && basis !== 'Current')
            throw new Error('Unexpected basis pick: ' + basis)
          const read = basis === 'PreRace' ? sentRead : current.read
          const outcome = yield* Effect.result(staffInput(journal, {
            line: 'Task', key: taskKey, read, move: 'next', input: {},
          }))
          if (Result.isSuccess(outcome)) {
            expect(outcome.success.following).toEqual([])
            current = outcome.success.state
          } else {
            expect(outcome.failure.code).toBe(basis === 'PreRace' ? 'Stale' : 'WrongMove')
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
            saw.add(basis === 'PreRace' ? 'PickupStale' : 'PickupWrongMove')
          }
          if (kind === 'mutant' && expected.racedPickup) {
            expect(Result.isFailure(outcome)).toBe(true)
            expectConsistent(current)
            const actual = yield* observe()
            expect(actual).toEqual({
              task: 'Dropped',
              changedIn: 1,
              journal: ['Close'],
              saw: [...saw].sort(),
              racedPickup: false,
            })
            expect(actual.task).not.toBe(expected.task)
            expect(actual.journal).not.toEqual(expected.journal)
            expect(actual.racedPickup).not.toBe(expected.racedPickup)
            caughtMutantDrift = true
            break
          }
          break
        }
        default:
          throw new Error('Unknown dropPickupRace action: ' + step.action)
      }

      if (caughtMutantDrift) break
      expectConsistent(current)
      expect(yield* observe()).toEqual(expected)
    }

    if (kind === 'mutant') {
      if (!caughtMutantDrift)
        throw new Error('The dropPickupRace mutant completed without catching racedPickup drift')
      return
    }
    if (kind === 'success') {
      expect(yield* observe()).toEqual({
        task: 'Working',
        changedIn: 1,
        journal: ['Pickup'],
        saw: ['DropStale'],
        racedPickup: false,
      })
    }
    if (kind === 'fault') {
      expect(yield* observe()).toEqual({
        task: 'Dropped',
        changedIn: 1,
        journal: ['Close'],
        saw: ['PickupStale', 'PickupWrongMove'],
        racedPickup: false,
      })
    }
  })))),
)
