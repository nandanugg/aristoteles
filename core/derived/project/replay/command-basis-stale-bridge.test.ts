// Real engine bridge for registered model check `commandBasisStale`:
// a `runTaskCommands` call whose receipt reservation is raced by a direction
// acceptance replacing the review basis fails with `Stale`, never runs the
// command, and releases its reservation so a later runner for the new basis can
// reserve, run, and commit. The mutant drops `basisCheck` and starts the command
// for the replaced basis; the real engine refuses it and catches the drift.
import { expect, test } from 'bun:test'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Deferred, Effect, Fiber, Result, Schema } from 'effect'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { open, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptDirection, promptDirection, resultInput, taskKey, toWorking } from '../../../../src/store/task.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { runTaskCommands, type TaskCommands } from '../../../effects/project-commands.ts'
import {
  Direction, DirectionVersion, acceptedVersion, taskCommandRules,
  type Of, type Project, type Refusal, type Task,
} from '../../../schema/project.ts'
import { readCommandCapture, type CommandRecord, type Committed, type Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'commandBasisStale'
const kinds = ['success', 'fault', 'mutant'] as const

const fixture = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

type ModelPhase = 'ReadyToReview' | 'Reviewing'
type ModelState = {
  readonly phase: ModelPhase
  readonly basis: number
  readonly reserved: number
  readonly ran: readonly number[]
  readonly staleRun: boolean
  readonly refused: boolean
}

const asPhase = (value: Plain | undefined): ModelPhase => {
  if (value === 'ReadyToReview' || value === 'Reviewing') return value
  throw new Error('Unexpected commandBasisStale phase: ' + JSON.stringify(value))
}

const asBool = (value: Plain | undefined, field: string): boolean => {
  if (typeof value === 'boolean') return value
  throw new Error('Expected boolean ' + field + ' in commandBasisStale state')
}

const readModelState = (state: Readonly<Record<string, Plain>>): ModelState => {
  if (!Array.isArray(state.ran)) throw new Error('Expected ran list in commandBasisStale state')
  return {
    phase: asPhase(state.phase),
    basis: integer(state.basis),
    reserved: integer(state.reserved),
    ran: state.ran.map(integer),
    staleRun: asBool(state.staleRun, 'staleRun'),
    refused: asBool(state.refused, 'refused'),
  }
}

const basisDirection = (basis: 1 | 2): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      standard.rules[0]!,
      {
        ...standard.rules[0]!,
        name: 'Command check',
        brief: 'The command passes.',
        verification: { _tag: 'Command', text: `printf '${basis}\\n' >> live-output` },
      },
    ],
  })),
})

const latestAccepted = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}

const taskOf = (project: Project): Task => {
  const task = project.tasks.get(taskKey)
  if (!task) throw new Error('Missing task ' + String(taskKey))
  return task
}

const basisOf = (project: Project): number => {
  const rule = taskCommandRules(project, taskOf(project)).find(({ verification }) => verification._tag === 'Command')
  if (!rule || rule.verification._tag !== 'Command') throw new Error('Expected a command rule')
  const match = /printf '(\d+)\\n' >> live-output/u.exec(rule.verification.text)
  if (!match) throw new Error('Unexpected command rule text: ' + rule.verification.text)
  return Number(match[1])
}

const phaseOf = (project: Project): ModelPhase => {
  const tag = taskOf(project).phase._tag
  if (tag === 'ReadyToReview' || tag === 'Reviewing') return tag
  throw new Error('Unexpected projected task phase: ' + tag)
}

const readRan = (outputFile: string): readonly number[] => {
  if (!existsSync(outputFile)) return []
  return readFileSync(outputFile, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => Number(line))
}

const accept = (journal: Journal, project: Project, value: Direction) =>
  acceptDirection(journal, project, value, latestAccepted(project))

type PendingRunner = {
  readonly basis: number
  readonly receipt: CommandRecord
  readonly go: Deferred.Deferred<void>
  readonly fiber: Fiber.Fiber<Result.Result<Committed, Refusal>>
}

test('commandBasisStale is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => fixture(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(dirname(path))
    const outputFile = join(directory, 'live-output')
    writeFileSync(join(directory, 'output'), '7')
    const journal = yield* open(path)
    const commands = liveTaskCommands(directory)
    const working = yield* toWorking(journal, basisDirection(1))
    let current: Project = (yield* staffInput(journal, resultInput(working.state.read))).state
    expectConsistent(current)

    let active: PendingRunner | undefined
    let staleRun = false
    let refused = false
    let mutantDriftCaught = false

    const observe = (project: Project): ModelState => ({
      phase: phaseOf(project),
      basis: basisOf(project),
      reserved: active ? active.basis : 0,
      ran: readRan(outputFile),
      staleRun,
      refused,
    })

    const trace = fixture(kind)
    expect(observe(current)).toEqual(readModelState(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = readModelState(step.state)
      switch (step.action) {
        case '':
          current = yield* readOpenProject(journal)
          break

        case 'reserve': {
          if (active) throw new Error('A runner already holds a reservation')
          const reservedBasis = basisOf(current)
          const begun = yield* Deferred.make<CommandRecord>()
          const go = yield* Deferred.make<void>()
          const pausing: TaskCommands = {
            ...commands,
            reserve: (receipt) => Effect.gen(function* () {
              const reservation = yield* commands.reserve(receipt)
              if (reservation._tag !== 'Reserved') return reservation
              yield* Deferred.succeed(begun, receipt)
              yield* Deferred.await(go).pipe(Effect.onInterrupt(() => reservation.release))
              return reservation
            }),
          }
          const fiber = yield* Effect.forkScoped(Effect.result(runTaskCommands(journal, taskKey, pausing)))
          const receipt = yield* Deferred.await(begun)
          active = { basis: reservedBasis, receipt, go, fiber }
          current = yield* readOpenProject(journal)
          break
        }

        case 'acceptDirection': {
          current = yield* accept(journal, current, basisDirection(2))
          expect(phaseOf(current)).toBe('ReadyToReview')
          expect(basisOf(current)).toBe(2)
          break
        }

        case 'runCheck': {
          if (!active) throw new Error('Expected a held reservation before runCheck')
          const runner = active
          active = undefined
          const ranBefore = readRan(outputFile).length
          const basisNow = basisOf(current)
          yield* Deferred.succeed(runner.go, undefined)
          const outcome = yield* Fiber.join(runner.fiber)
          current = yield* readOpenProject(journal)
          const ranAfter = readRan(outputFile).length
          if (runner.basis !== basisNow && ranAfter > ranBefore) staleRun = true

          if (Result.isSuccess(outcome)) {
            current = outcome.success.state
            expect(phaseOf(current)).toBe('Reviewing')
            expect((yield* readCommandCapture(directory, runner.receipt))._tag).toBe('Captured')
          } else {
            expect(outcome.failure.code).toBe('Stale')
            expect(phaseOf(current)).toBe('ReadyToReview')
            expect(ranAfter).toBe(ranBefore)
            expect(yield* readCommandCapture(directory, runner.receipt)).toEqual({ _tag: 'NotStarted' })
            refused = true
          }

          if (kind === 'mutant' && expected.staleRun) {
            const actual = observe(current)
            expect(Result.isFailure(outcome)).toBe(true)
            expect(expected.refused).toBe(false)
            expect(expected.ran).toEqual([1])
            expect(actual.staleRun).toBe(false)
            expect(actual.refused).toBe(true)
            expect(actual.reserved).toBe(0)
            expect(actual.ran).toEqual([])
            expect(existsSync(outputFile)).toBe(false)
            expect(actual).not.toEqual(expected)
            mutantDriftCaught = true
          }
          break
        }

        default:
          throw new Error('Unknown commandBasisStale action: ' + step.action)
      }

      expectConsistent(current)
      if (mutantDriftCaught) break
      expect(observe(current)).toEqual(expected)
    }

    if (kind === 'success') {
      expect(observe(current)).toEqual({
        phase: 'Reviewing', basis: 1, reserved: 0, ran: [1], staleRun: false, refused: false,
      })
    }
    if (kind === 'fault') {
      expect(observe(current)).toEqual({
        phase: 'Reviewing', basis: 2, reserved: 0, ran: [2], staleRun: false, refused: true,
      })
    }
    if (kind === 'mutant') {
      expect(mutantDriftCaught).toBe(true)
    }
  })))),
  30_000,
)
