// Real engine bridge for registered model check `parentReviewDropRace`:
// a drop request on an assigned parent review moves it to Requested and blocks any late
// review report until the reviewer confirms a Review stop or its session ends (closing
// the parent Dropped), whereas a review report that lands first finishes the parent Done
// and refuses a later drop. The mutant drops `blocksLateReview` so a late review report
// while Requested finishes Done; the real engine refuses it and catches the drift.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection, reviewAs, taskKey } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { taskDuty } from '../../../derived/project/waits.ts'
import {
  Direction, ReadPosition, TaskKey, taskDropRequest, taskReviewCriteria,
  type Of, type Project, type StoredEvent,
} from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { readTrace, registeredChecks } from './driver.ts'
import type { Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'parentReviewDropRace'
const kinds = ['success', 'fault', 'mutant'] as const

const direct = TaskKey.make('task:direct')
const handoff = TaskKey.make('task:handoff')
const taskLine = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const direction = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Work directly', role: host.key },
    { name: 'Hand off the work', role: host.key },
  ]),
})

type Phase = 'Assigned' | 'Requested' | 'Done' | 'Dropped'
type SessionState = 'Live' | 'Ended'
type JournalEvent = 'DropRequest' | 'ReviewDone' | 'Stopped' | 'EndSession' | 'Close'
type Shot = {
  readonly phase: Phase
  readonly session: SessionState
  readonly journal: readonly JournalEvent[]
  readonly saw: readonly string[]
  readonly lateReview: boolean
}

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const expectString = (value: Plain | undefined, label: string): string => {
  if (typeof value === 'string') return value
  throw new Error('Expected string for ' + label)
}

const decodeJournalEvent = (entry: Plain): JournalEvent => {
  if (entry === 'DropRequest' || entry === 'ReviewDone' || entry === 'Stopped' ||
      entry === 'EndSession' || entry === 'Close') return entry
  throw new Error('Unexpected parentReviewDropRace journal event: ' + JSON.stringify(entry))
}

const decodeShot = (raw: Readonly<Record<string, Plain>>): Shot => {
  const phase = expectString(raw.phase, 'phase')
  if (phase !== 'Assigned' && phase !== 'Requested' && phase !== 'Done' && phase !== 'Dropped')
    throw new Error('Unexpected phase: ' + phase)
  const sessionState = expectString(raw.session, 'session')
  if (sessionState !== 'Live' && sessionState !== 'Ended')
    throw new Error('Unexpected session state: ' + sessionState)
  if (!Array.isArray(raw.journal)) throw new Error('Expected journal array')
  if (!Array.isArray(raw.saw)) throw new Error('Expected saw array')
  if (typeof raw.lateReview !== 'boolean') throw new Error('Expected boolean lateReview')
  return {
    phase,
    session: sessionState,
    journal: raw.journal.map(decodeJournalEvent),
    saw: raw.saw.map((item) => expectString(item, 'saw')),
    lateReview: raw.lateReview,
  }
}

const nameOf = (event: StoredEvent): JournalEvent | undefined => {
  if (event.line === 'Session' && event.key === session.key &&
      (event.from === 'Live' || event.from === 'Paused') && event.move === 'next' &&
      event.input.observed._tag === 'Ended') return 'EndSession'
  if (event.line !== 'Task' || event.key !== taskKey) return undefined
  if (event.from === 'Reviewing' && event.move === 'drop') return 'DropRequest'
  if (event.from === 'Reviewing' && event.move === 'next') return 'ReviewDone'
  if (event.from === 'Requested' && event.move === 'stopped') return 'Stopped'
  if (event.from === 'Requested' && event.move === 'close') return 'Close'
  return undefined
}

const phaseOf = (project: Project): Phase => {
  const phase = project.tasks.get(taskKey)?.phase
  if (!phase) throw new Error('Missing parent task')
  if (phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') return 'Assigned'
  if (phase._tag === 'Requested' || phase._tag === 'Done' || phase._tag === 'Dropped') return phase._tag
  throw new Error('Unexpected parent task phase: ' + phase._tag)
}

const sessionStateOf = (project: Project): SessionState => {
  const current = project.sessions.get(session.key)
  if (current?._tag === 'Live') return 'Live'
  if (current?._tag === 'Ended') return 'Ended'
  throw new Error('Unexpected session state: ' + (current?._tag ?? 'Missing'))
}

const part = (task: Of<typeof TaskKey>) => ({
  task,
  name: task,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Work directly',
  order: { _tag: 'Independent' as const },
  why: 'This part fits one attempt.',
})

const quote = (file: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text: '7' },
})

const facts = (project: Project, key: Of<typeof TaskKey>, file: string) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: 'Holds' as const, criterion, evidence: quote(file),
  })),
  notes: [],
})

const dropInput = (project: Project, key: Of<typeof TaskKey>) => ({
  ...taskLine(key),
  read: project.read,
  move: 'drop',
  input: {
    why: 'The sender has withdrawn this work.',
    found: { _tag: 'NotStarted' as const, evidence: [artifactQuote] },
  },
})

const setupAssignedParentReview = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, direction)
  const { key, ...draft } = draftFor(active)
  const opened = (yield* ownerInput(journal, {
    ...taskLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: {
        why: 'Place the work with the staff who do it.',
        reviewFit: 'The result fits one review.',
        parts: [part(direct), part(handoff)],
      },
    },
  })).state
  const working = (yield* staffInput(journal, { ...taskLine(direct), read: opened.read, move: 'next', input: {} })).state
  const reported = (yield* staffInput(journal, {
    ...taskLine(direct), read: working.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{ path: 'first.txt', image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const ready = (yield* recordTaskCommands(journal, direct, reported.read, [])).state
  const directReviewer = (yield* startChild(journal, ready, direct, session, 'Review')).state
  const directDone = (yield* submit(journal, {
    ...taskLine(direct), read: directReviewer.read, move: 'review',
    input: { findings: facts(directReviewer, direct, 'first.txt') },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(directReviewer, taskLine(direct))) }))).state
  const collected = (yield* staffInput(journal, dropInput(directDone, handoff))).state
  return (yield* startChild(journal, collected, taskKey, session, 'Review')).state
})

test('parentReviewDropRace is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  const traces = kinds.map((kind) => traceOf(kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  expect(traces.every(({ states }) => states.length > 1)).toBe(true)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf(kind)
    const assignment = yield* setupAssignedParentReview(journal)
    const baseline = ReadPosition.make(assignment.read)
    const actor = reviewAs(assignment, taskLine(taskKey))
    const reviewed = facts(assignment, taskKey, 'first.txt')

    let current = assignment
    const saw = new Set<string>()
    let caughtMutantDrift = false

    const observe = () => Effect.promise(async (): Promise<Shot> => {
      const project = await Effect.runPromise(readOpenProject(journal))
      const events = await Effect.runPromise(journal.eventsAfter(baseline))
      return {
        phase: phaseOf(project),
        session: sessionStateOf(project),
        journal: events.flatMap((event) => {
          const mapped = nameOf(event)
          return mapped === undefined ? [] : [mapped]
        }),
        saw: [...saw].sort(),
        lateReview: false,
      }
    })

    expectConsistent(current)
    expect(yield* observe()).toEqual(decodeShot(trace.states[0]!.state))

    for (const step of trace.states.slice(1)) {
      const expected = decodeShot(step.state)
      const beforeRead = current.read

      switch (step.action) {
        case '':
          break
        case 'drop': {
          const outcome = yield* Effect.result(ownerInput(journal, dropInput(current, taskKey)))
          if (Result.isSuccess(outcome)) {
            current = outcome.success.state
            expect(current.tasks.get(taskKey)?.phase._tag).toBe('Requested')
            expect(taskDropRequest(current.tasks.get(taskKey)!)).toMatchObject({ _tag: 'Requested' })
            expect(taskDuty(current.tasks.get(taskKey)!)).toBe('Staff')
          } else {
            expect(outcome.failure.code).toBe('WrongMove')
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
            saw.add('LateDropRefused')
          }
          break
        }
        case 'review': {
          const outcome = yield* Effect.result(submit(journal, {
            ...taskLine(taskKey), read: assignment.read, move: 'review', input: { findings: reviewed },
          }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) })))
          if (Result.isSuccess(outcome)) {
            current = outcome.success.state
            expect(current.tasks.get(taskKey)?.phase._tag).toBe('Done')
          } else {
            expect(outcome).toMatchObject({
              _tag: 'Failure',
              failure: { code: 'WrongMove', why: expect.stringContaining('requested a stop') },
            })
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
            if (kind === 'mutant' && expected.phase === 'Done' && expected.lateReview) {
              expectConsistent(current)
              const actual = yield* observe()
              expect(actual).toEqual({
                phase: 'Requested',
                session: 'Live',
                journal: ['DropRequest'],
                saw: [],
                lateReview: false,
              })
              expect(actual.phase).not.toBe(expected.phase)
              expect(actual.lateReview).not.toBe(expected.lateReview)
              caughtMutantDrift = true
              break
            }
            saw.add('LateReviewRefused')
          }
          break
        }
        case 'confirmStop': {
          const stopped = yield* submit(journal, {
            ...taskLine(taskKey), read: current.read, move: 'stopped',
            input: {
              _tag: 'Review', queuedIn: actor.queuedIn,
              found: { _tag: 'Finished', evidence: [artifactQuote] },
            },
          }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
          expect(stopped.following).toEqual([])
          current = stopped.state
          break
        }
        case 'endSession': {
          const ended = yield* observeSession(journal, current, session.key, 'Ended')
          expect(ended.following.map(({ move }) => move)).toEqual(['close'])
          current = ended.state
          break
        }
        default:
          throw new Error('Unknown parentReviewDropRace action: ' + step.action)
      }

      if (caughtMutantDrift) break
      expectConsistent(current)
      expect(yield* observe()).toEqual(expected)
    }

    expectConsistent(current)
    expect(Result.getOrThrow(fold(
      yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot(),
    ))).toEqual(current)

    if (kind === 'success') {
      expect(yield* observe()).toEqual({
        phase: 'Done', session: 'Live', journal: ['ReviewDone'], saw: ['LateDropRefused'], lateReview: false,
      })
    }
    if (kind === 'fault') {
      const finalState = yield* observe()
      expect(finalState.phase).toBe('Dropped')
      expect(finalState.saw).toEqual(['LateReviewRefused'])
    }
    if (kind === 'mutant') {
      expect(caughtMutantDrift).toBe(true)
    }
  })))),
)
