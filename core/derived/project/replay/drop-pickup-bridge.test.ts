// Real engine bridge for registered model check `dropPickup`:
// close waits for an exact confirmed stop by the current executor after it sees the
// request (for both leaf work attempts and assigned parent reviews). Another executor,
// an older attempt/assignment, or a still-running attempt without an exact stop is
// refused. The mutant drops `checkStop` and closes on `StillRunning`; the real engine
// refuses that step and diverges from the mutant trace.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { waitOnProject, waitOnTaskReview } from '../../../../adapters/cli/commands/project.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import {
  create, open, ownerInput, role, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../../../src/store/project.probe.ts'
import { acceptStaffing, direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { activateTasks, artifactQuote, draftFor, resultInput, reviewAs, send } from '../../../../src/store/task.probe.ts'
import { Authority, commitProjectMove, submit, type AuthenticatedActor } from '../../../actions/project.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Address, Direction, EventNumber, ReadPosition, Staff, StaffSessionKey, TaskKey, staffedIn,
  type LiveSession, type Of, type Project, type StoredEvent,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { readTrace, record, registeredChecks } from './driver.ts'
import { picked, type Plain } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const check = 'dropPickup'
const kinds = ['success', 'fault', 'mutant'] as const
const taskKey = TaskKey.make('task:sample')
const leftKey = TaskKey.make('task:left')
const rightKey = TaskKey.make('task:right')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const

type Assignment = 'Work' | 'ParentReview'
type TaskState = 'Sent' | 'Working' | 'Requested' | 'Dropped'
type SessionState = 'Live' | 'Ended'
type JournalEntry =
  | 'Pickup'
  | 'Request'
  | 'Close'
  | 'End'
  | { readonly tag: 'Stop'; readonly value: 'ExactStop' | 'StillRunning' | 'OlderAttempt' }
type Shot = {
  readonly assignment: Assignment
  readonly task: TaskState
  readonly session: SessionState
  readonly journal: readonly JournalEntry[]
  readonly saw: readonly string[]
}

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

const expectString = (value: Plain | undefined, label: string): string => {
  if (typeof value === 'string') return value
  throw new Error('Expected string for ' + label)
}

const decodeJournalEntry = (entry: Plain): JournalEntry => {
  if (entry === 'Pickup' || entry === 'Request' || entry === 'Close' || entry === 'End') return entry
  const tagged = record(entry)
  if (tagged.tag === 'Stop' &&
      (tagged.value === 'ExactStop' || tagged.value === 'StillRunning' || tagged.value === 'OlderAttempt')) {
    return { tag: 'Stop', value: tagged.value }
  }
  throw new Error('Unexpected dropPickup journal entry: ' + JSON.stringify(entry))
}

const decodeShot = (raw: Readonly<Record<string, Plain>>): Shot => {
  const assignment = expectString(raw.assignment, 'assignment')
  if (assignment !== 'Work' && assignment !== 'ParentReview')
    throw new Error('Unexpected assignment: ' + assignment)
  const task = expectString(raw.task, 'task')
  if (task !== 'Sent' && task !== 'Working' && task !== 'Requested' && task !== 'Dropped')
    throw new Error('Unexpected task state: ' + task)
  const sessionState = expectString(raw.session, 'session')
  if (sessionState !== 'Live' && sessionState !== 'Ended')
    throw new Error('Unexpected session state: ' + sessionState)
  if (!Array.isArray(raw.journal)) throw new Error('Expected journal array')
  if (!Array.isArray(raw.saw)) throw new Error('Expected saw array')
  return {
    assignment,
    task,
    session: sessionState,
    journal: raw.journal.map(decodeJournalEntry),
    saw: raw.saw.map((item) => expectString(item, 'saw')),
  }
}

const nameOf = (assignment: Assignment, event: StoredEvent): JournalEntry | undefined => {
  if (event.line === 'Session' && event.key === session.key &&
      (event.from === 'Live' || event.from === 'Paused') && event.move === 'next' &&
      event.input.observed._tag === 'Ended') return 'End'
  if (event.line !== 'Task' || event.key !== taskKey) return undefined
  if (assignment === 'Work') {
    if (event.from === 'Sent' && event.move === 'next') return 'Pickup'
    if (event.from === 'Working' && event.move === 'stop') return 'Request'
  } else {
    if (event.from === 'Reviewing' && event.move === 'assign') return 'Pickup'
    if (event.from === 'Reviewing' && event.move === 'drop') return 'Request'
  }
  if (event.from === 'Requested' && event.move === 'stopped') return { tag: 'Stop', value: 'ExactStop' }
  if (event.from === 'Requested' && event.move === 'close') return 'Close'
  return undefined
}

const part = (key: Of<typeof TaskKey>) => ({
  task: key,
  name: String(key),
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: stages[0],
  order: { _tag: 'Independent' as const },
  why: 'This part fits one attempt.',
})

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    const working = (yield* staffInput(journal, {
      line: 'Task', key, read: project.read, move: 'next', input: {},
    }, live)).state
    const reported = (yield* staffInput(journal, { ...resultInput(working.read), key }, live)).state
    const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
    const reviewer = (yield* startChild(journal, ready, key, live, 'Review')).state
    const actor = reviewAs(reviewer, { line: 'Task', key }, live)
    return (yield* submit(journal, {
      line: 'Task', key, read: reviewer.read, move: 'review', input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
  })

const setupProject = (journal: Journal, assignment: Assignment) => Effect.gen(function* () {
  const maker = role('maker')
  const otherStaff = Schema.decodeUnknownSync(Staff)({
    ...staff,
    key: 'staff:other',
    name: 'Other Worker',
    roles: [maker.key],
    subagents: { _tag: 'None' },
  })
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction,
    standards: [],
    ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal, [maker])
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[staff.key, staff], [otherStaff.key, otherStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const active = yield* activateTasks(journal, staffed, selected)
  const otherKey = StaffSessionKey.make('session:' + '2'.repeat(32))
  const withOther = (yield* startSession(journal, active, {
    key: otherKey,
    staff: otherStaff.key,
    address: { _tag: 'Pane', id: Address.Pane.make('%3') },
    staffedIn: staffedIn(active),
  })).state
  const liveCurrent = withOther.sessions.get(session.key)
  const liveOther = withOther.sessions.get(otherKey)
  if (liveCurrent?._tag !== 'Live' || liveOther?._tag !== 'Live')
    throw new Error('Expected both current and other live sessions')

  if (assignment === 'Work') {
    const sent = (yield* send(journal, withOther.read, taskKey)).state
    return { state: sent, liveCurrent, liveOther, reviewQueuedIn: undefined as Of<typeof EventNumber> | undefined }
  }

  const { key: parent, ...draft } = draftFor(withOther, taskKey)
  const openedParent = (yield* ownerInput(journal, {
    line: 'Task', key: parent, read: withOther.read, move: 'open',
    input: {
      _tag: 'Partition',
      ...draft,
      partition: {
        why: 'Separate the work by purpose.',
        reviewFit: 'The handoff fits one review.',
        parts: [part(leftKey), part(rightKey)],
      },
    },
  })).state
  const leftDone = yield* finishPart(journal, openedParent, leftKey, liveCurrent)
  const collected = (yield* staffInput(journal, {
    line: 'Task', key: rightKey, read: leftDone.read, move: 'drop',
    input: { why: 'The sender retired this part.' },
  }, liveCurrent)).state
  const ready = collected.tasks.get(taskKey)?.phase._tag === 'ReadyToReview'
    ? (yield* recordTaskCommands(journal, taskKey, collected.read, [])).state
    : collected
  const parentPhase = ready.tasks.get(taskKey)?.phase
  if (parentPhase?._tag !== 'Reviewing' || parentPhase.assignment._tag !== 'Waiting')
    throw new Error('Expected parent task waiting for review pickup')
  return { state: ready, liveCurrent, liveOther, reviewQueuedIn: parentPhase.assignment.queuedIn }
})

const taskStateOf = (assignment: Assignment, project: Project): TaskState => {
  const phase = project.tasks.get(taskKey)?.phase
  if (!phase) throw new Error('Missing tracked task')
  if (phase._tag === 'Requested' || phase._tag === 'Dropped') return phase._tag
  if (assignment === 'Work') {
    if (phase._tag === 'Sent' || phase._tag === 'Working') return phase._tag
    throw new Error('Unexpected Work task phase: ' + phase._tag)
  }
  if (phase._tag === 'Reviewing')
    return phase.assignment._tag === 'Waiting' ? 'Sent' : 'Working'
  throw new Error('Unexpected ParentReview task phase: ' + phase._tag)
}

const sessionStateOf = (project: Project): SessionState => {
  const current = project.sessions.get(session.key)
  if (current?._tag === 'Live') return 'Live'
  if (current?._tag === 'Ended') return 'Ended'
  throw new Error('Unexpected session phase: ' + (current?._tag ?? 'Missing'))
}

const submitAs = (journal: Journal, actor: AuthenticatedActor, input: unknown) =>
  submit(journal, input).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))

test('dropPickup is registered and all three witnesses share one model revision', () => {
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => traceOf(kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test('dropPickup witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf(kind)
    const initial = decodeShot(trace.states[0]!.state)
    const assignment = initial.assignment
    const setup = yield* setupProject(journal, assignment)
    let current = setup.state
    const { liveCurrent, liveOther } = setup
    let reviewQueuedIn = setup.reviewQueuedIn
    const baseline = ReadPosition.make(current.read)
    let preRequestRead = current.read
    let noticedRead: Of<typeof ReadPosition> | undefined
    const saw = new Set<string>()
    let caughtMutantDrift = false

    const observe = () => Effect.promise(async (): Promise<Shot> => {
      const project = await Effect.runPromise(readOpenProject(journal))
      const events = await Effect.runPromise(journal.eventsAfter(baseline))
      return {
        assignment,
        task: taskStateOf(assignment, project),
        session: sessionStateOf(project),
        journal: events.flatMap((event) => {
          const mapped = nameOf(assignment, event)
          return mapped === undefined ? [] : [mapped]
        }),
        saw: [...saw].sort(),
      }
    })

    expectConsistent(current)
    expect(yield* observe()).toEqual(initial)

    for (let index = 1; index < trace.states.length; index++) {
      const step = trace.states[index]!
      const expected = decodeShot(step.state)
      const before = yield* observe()
      const beforeRead = current.read

      switch (step.action) {
        case '':
          break
        case 'pickup': {
          if (assignment === 'Work') {
            current = (yield* staffInput(journal, {
              line: 'Task', key: taskKey, read: current.read, move: 'next', input: {},
            }, liveCurrent)).state
          } else {
            current = (yield* startChild(journal, current, taskKey, liveCurrent, 'Review')).state
            const phase = current.tasks.get(taskKey)?.phase
            if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
              throw new Error('Expected assigned parent review after pickup')
            reviewQueuedIn = phase.assignment.queuedIn
          }
          preRequestRead = current.read
          break
        }
        case 'request': {
          preRequestRead = current.read
          current = (yield* ownerInput(journal, {
            line: 'Task', key: taskKey, read: current.read, move: 'drop',
            input: { why: 'The sender withdraws this work.' },
          })).state
          break
        }
        case 'interaction': {
          const waited = yield* waitOnProject(journal, Effect.succeed(liveCurrent.key), current.read)
          expect(waited.step).toMatchObject({ _tag: 'Available', for: 'Stop', subject: { _tag: 'Task', task: { key: taskKey } } })
          expect(projectTaskWords(waited.project, waited.project.tasks.get(taskKey)!)).toContain('Stop this assignment')
          if (assignment === 'ParentReview') {
            if (reviewQueuedIn === undefined) throw new Error('Missing parent review assignment for interaction')
            const reviewActor: AuthenticatedActor = {
              _tag: 'Review', line: 'Task', key: taskKey, session: liveCurrent, queuedIn: reviewQueuedIn,
            }
            const reviewWait = yield* waitOnTaskReview(journal, Effect.succeed(reviewActor))
            expect(reviewWait.task.key).toBe(taskKey)
            expect(projectTaskWords(reviewWait.project, reviewWait.task)).toContain('Stop this assignment')
          }
          noticedRead = current.read
          saw.add('Notice')
          break
        }
        case 'confirm': {
          const executor = expectString(picked(step.picks.executor) ?? undefined, 'executor')
          const proof = expectString(picked(step.picks.proof) ?? undefined, 'proof')
          if (executor !== 'Current' && executor !== 'Other')
            throw new Error('Unexpected executor pick: ' + executor)
          if (proof !== 'ExactStop' && proof !== 'StillRunning' && proof !== 'OlderAttempt')
            throw new Error('Unexpected proof pick: ' + proof)

          const actorSession = executor === 'Current' ? liveCurrent : liveOther
          const actor: AuthenticatedActor = assignment === 'Work'
            ? { _tag: 'Staff', session: actorSession }
            : {
                _tag: 'Review',
                line: 'Task',
                key: taskKey,
                session: actorSession,
                queuedIn: reviewQueuedIn ?? EventNumber.make(1),
              }

          const readForConfirm = before.task === 'Requested'
            ? (noticedRead ?? preRequestRead)
            : current.read

          let outcome: Result.Result<{ readonly state: Project; readonly following: readonly StoredEvent[] }, unknown>
          if (proof === 'StillRunning') {
            // Attempting to close a requested task while the executor session is still live
            // (running without an exact stop confirmation) is refused by Task.close.
            outcome = yield* Effect.result(commitProjectMove(journal, { _tag: 'Human' }, current.read, () =>
              Result.succeed({
                line: 'Task' as const,
                key: taskKey,
                from: 'Requested' as const,
                move: 'close' as const,
                input: { session: actorSession.key },
              }),
            ))
            // When the task is already Requested and the Current executor is still running,
            // submitting its work/review report instead of confirming a stop is also refused.
            if (before.task === 'Requested' && executor === 'Current') {
              const reportOutcome = assignment === 'Work'
                ? yield* Effect.result(staffInput(journal, { ...resultInput(readForConfirm), key: taskKey }, liveCurrent))
                : yield* Effect.result(submitAs(journal, actor, {
                    line: 'Task', key: taskKey, read: readForConfirm, move: 'review',
                    input: { facts: { outcomes: [], findings: [] } },
                  }))
              expect(reportOutcome).toMatchObject({
                _tag: 'Failure',
                failure: { code: 'WrongMove', why: expect.stringContaining('requested a stop') },
              })
            }
          } else {
            const found = { _tag: 'NotStarted' as const, evidence: [artifactQuote] }
            const stopInput = assignment === 'Work'
              ? { _tag: 'Work' as const, attempt: proof === 'ExactStop' ? 1 : 2, found }
              : {
                  _tag: 'Review' as const,
                  queuedIn: proof === 'ExactStop'
                    ? (reviewQueuedIn ?? EventNumber.make(1))
                    : EventNumber.make(Math.max(1, Number(reviewQueuedIn ?? 2) - 1)),
                  found,
                }
            outcome = yield* Effect.result(submitAs(journal, actor, {
              line: 'Task', key: taskKey, read: readForConfirm, move: 'stopped', input: stopInput,
            }))
          }

          if (Result.isSuccess(outcome)) {
            current = outcome.success.state
            expect(outcome.success.following).toEqual([])
          } else {
            saw.add('BadConfirmation')
            expect(yield* journal.eventsAfter(beforeRead)).toEqual([])
          }

          if (kind === 'mutant' && expected.task === 'Dropped' && proof === 'StillRunning') {
            expect(Result.isFailure(outcome)).toBe(true)
            expectConsistent(current)
            const actual = yield* observe()
            expect(actual).toEqual({
              assignment,
              task: 'Requested',
              session: 'Live',
              journal: ['Pickup', 'Request'],
              saw: [...saw].sort(),
            })
            expect(actual.task).not.toBe(expected.task)
            expect(actual.journal).not.toEqual(expected.journal)
            caughtMutantDrift = true
            break
          }
          break
        }
        case 'end': {
          current = (yield* observeSession(journal, current, liveCurrent.key, 'Ended')).state
          break
        }
        default:
          throw new Error('Unknown dropPickup action: ' + step.action)
      }

      if (caughtMutantDrift) break
      expectConsistent(current)
      expect(yield* observe()).toEqual(expected)
    }

    if (kind === 'mutant') {
      if (!caughtMutantDrift)
        throw new Error('The dropPickup mutant completed without catching StillRunning drift')
      return
    }
    if (kind === 'success') {
      expect(yield* observe()).toMatchObject({
        assignment: 'Work',
        task: 'Dropped',
        session: 'Live',
        journal: ['Pickup', 'Request', { tag: 'Stop', value: 'ExactStop' }],
      })
    }
    if (kind === 'fault') {
      const observed = yield* observe()
      expect(observed.task).toBe('Requested')
      expect(observed.saw).toContain('BadConfirmation')
    }
  }))),
))
