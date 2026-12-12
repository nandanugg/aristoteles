import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectReportCommand, waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { taskDuty } from '../../../derived/project/waits.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { artifactQuote, resultInput, send, taskKey, taskLine, toWorking } from '../../../../src/store/task.probe.ts'
import { Authority } from '../../../actions/project.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { Projection, ProposalValue, ReadPosition, StoredEvents, TaskKey, QuestionKey, EventNumber, taskDropRequest, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { applyTaskMove } from '../../../state/task.ts'
import { noHistory } from '../../../state/history.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const drop = (journal: Journal, state: Project) => ownerInput(journal, {
  ...taskLine, read: state.read, move: 'drop',
  input: { why: 'The intended work has changed.' },
})
const confirm = (journal: Journal, state: Project, attempt = 1) =>
  staffInput(journal, { ...taskLine, read: state.read, move: 'stopped',
    input: { _tag: 'Work', attempt, found: { _tag: 'NotStarted' as const, evidence: [artifactQuote] } } })
const report = (journal: Journal, state: Project) =>
  projectReportCommand(journal, taskKey, state.read, Bun.YAML.stringify(resultInput(state.read).input)).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Staff', session } as const) }),
  )

for (const kind of ['success', 'fault', 'mutant'] as const) test('picked-up drop witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'dropPickup'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const final = trace.states.at(-1)!.state
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const before = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => before.json()), () => {}))
    const requested = (yield* drop(journal, working)).state
    expectConsistent(requested)
    expect(requested.tasks.get(taskKey)?.phase._tag).toBe('Requested')
    // The work names the attempt; the phase does not store the same number twice.
    const requestedPhase = requested.tasks.get(taskKey)!.phase
    expect(requestedPhase).toMatchObject({ _tag: 'Requested', work: { _tag: 'Attempt', attempt: 1 } })
    expect(requestedPhase._tag === 'Requested' && 'lastAttempt' in requestedPhase).toBe(false)
    // The request stores no observation: the stopped attempt has not reported one.
    expect(requestedPhase._tag === 'Requested' && 'observed' in requestedPhase).toBe(false)
    expect(taskDuty(requested.tasks.get(taskKey)!)).toBe('Staff')
    const step = yield* waitOnProject(journal, Effect.succeed(session.key), working.read)
    expect(step.step).toMatchObject({ _tag: 'Available', for: 'Stop' })
    expect(projectTaskWords(step.project, step.project.tasks.get(taskKey)!)).toContain('Stop this assignment')
    expect(yield* Effect.result(report(journal, working))).toMatchObject({
      _tag: 'Failure', failure: { why: expect.stringContaining('requested a stop') },
    })
    expect(yield* Effect.result(drop(journal, requested))).toMatchObject({ _tag: 'Failure' })
    expect(yield* Effect.result(confirm(journal, requested, 2))).toMatchObject({ _tag: 'Failure' })
    expect(yield* journal.eventsAfter(requested.read)).toEqual([])
    const paused = (yield* observeSession(journal, requested, session.key, 'Paused')).state
    expectConsistent(paused)
    expect(taskDropRequest(paused.tasks.get(taskKey)!)).toMatchObject({ _tag: 'Requested' })
    expect(yield* Effect.result(confirm(journal, paused))).toMatchObject({ _tag: 'Failure' })
    expect(yield* journal.eventsAfter(paused.read)).toEqual([])
    const resumed = (yield* observeSession(journal, paused, session.key, 'Live')).state
    const stopped = yield* confirm(journal, resumed)
    expectConsistent(stopped.state)
    expect(stopped.following).toEqual([])
    expect(stopped.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', observed: { _tag: 'None' }, found: { _tag: 'NotStarted' },
    })
    // One loop over the states this witness mapped, so the audit sees the comparator
    // where the states are built rather than only in a later test.
    for (const mapped of [requested, paused, stopped.state]) {
      expectConsistent(mapped)
    }
    if (kind === 'mutant') expect(final.task).toBe('Dropped')
    if (kind === 'fault') expect(final.task).toBe('Requested')
    expect(yield* Effect.result(confirm(journal, stopped.state))).toMatchObject({ _tag: 'Failure' })
    expect(yield* journal.eventsAfter(stopped.state.read)).toEqual([])
    const stream = yield* projectEvents(journal, working.read)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => stream.json())))).toEqual(stopped.state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(stopped.state)
  })))),
)

test('sender and work report each win their respective drop races', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = (yield* toWorking(journal)).state
    const cancelled = (yield* drop(journal, first)).state
    const settled = (yield* confirm(journal, cancelled)).state
    expectConsistent(settled)
    const later = TaskKey.make('task:before-pickup')
    const sent = (yield* send(journal, settled.read, later)).state
    const dropped = yield* ownerInput(journal, { line: 'Task', key: later,
      read: sent.read, move: 'drop', input: { why: 'No executor picked it up.' },
    })
    expect(dropped.following).toEqual([])
    expect(yield* Effect.result(staffInput(journal, { line: 'Task', key: later, read: sent.read, move: 'next', input: {} })))
      .toMatchObject({ _tag: 'Failure' })
    const other = TaskKey.make('task:report-first')
    const sentOther = (yield* send(journal, dropped.state.read, other)).state
    const working = (yield* staffInput(journal, { line: 'Task', key: other, read: sentOther.read, move: 'next', input: {} })).state
    const written = (yield* staffInput(journal, { ...resultInput(working.read), key: other })).state
    expect(written.tasks.get(other)?.phase._tag).toBe('ReadyToReview')
    // B13: a drop after the report carries that report as its observation, so the attempt is
    // settled even though the work was stopped.
    const after = yield* ownerInput(journal, { line: 'Task', key: other,
      read: written.read, move: 'drop', input: { why: 'The work report arrived first.',
        found: { _tag: 'Finished', evidence: [artifactQuote] } },
    })
    expect(after.state.tasks.get(other)?.phase).toMatchObject({ _tag: 'Dropped', observed: { _tag: 'Present' } })
    expectConsistent(after.state)
  })))),
)

test('a pending drop closed by the session end drops the task’s open question in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const subject = { line: 'Question', owner: { _tag: 'Task', key: taskKey }, key: QuestionKey.make('question:drop') } as const
    const input = { to: { _tag: 'Human' }, text: 'Should this work continue?', expects: { _tag: 'ShortAnswer' } }
    const asked = (yield* staffInput(journal, { ...subject, read: working.read, move: 'open', input })).state
    const requested = (yield* drop(journal, asked)).state
    const paused = (yield* observeSession(journal, requested, session.key, 'Paused')).state
    const ended = yield* observeSession(journal, paused, session.key, 'Ended')
    expect(ended.following).toMatchObject([
      { key: taskKey, move: 'close' },
      { ...subject, from: 'Open', move: 'drop', input: { why: 'The intended work has changed.' } },
    ])
    expect(ended.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Dropped', observed: { _tag: 'None' }, found: { _tag: 'None' },
    })
    expect(ended.state.tasks.get(taskKey)?.questions.get(subject.key)?.state).toMatchObject({
      _tag: 'Dropped', why: 'The intended work has changed.',
    })
    expect(yield* Effect.result(ownerInput(journal, { ...subject, read: ended.state.read, move: 'answer',
      input: { answer: { _tag: 'ShortAnswer', text: 'Too late.' } } })))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(ended.state)
  })))),
)

// The reason decides the destination, so a Review work (which can only end as a drop) refuses
// the Budget reason instead of raising a review.
test('a requested stop whose work is a review refuses the Budget reason', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const requested = (yield* drop(journal, working)).state
    const task = requested.tasks.get(taskKey)!
    const phase = task.phase
    if (phase._tag !== 'Requested' || phase.work._tag !== 'Attempt')
      throw new Error('Expected a requested stop on an attempt')
    const assignment = {
      _tag: 'Assigned' as const, actor: { _tag: 'Session' as const, key: session.key },
      queuedIn: EventNumber.make(1),
    }
    const illegal = { ...task, phase: { ...phase,
      reason: { _tag: 'Budget' as const, previous: { _tag: 'None' as const }, feedback: { _tag: 'None' as const } },
      work: { _tag: 'Review' as const, assignment } } }
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const event = {
      number: EventNumber.make(Number(requested.read) + 1),
      actor: { _tag: 'Session' as const, key: session.key },
      read: requested.read, at: events.at(-1)!.at,
      line: 'Task' as const, key: taskKey, from: 'Requested' as const, move: 'stopped' as const,
      input: { _tag: 'Review' as const, queuedIn: assignment.queuedIn, found: { _tag: 'None' as const } },
    }
    expect(Result.isFailure(applyTaskMove(requested, illegal, event, noHistory))).toBe(true)
  })))))

test('confirmed session end closes a pending drop and restarts other work in the same append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = (yield* toWorking(journal)).state
    const other = TaskKey.make('task:continue')
    const sent = (yield* send(journal, first.read, other)).state
    const working = (yield* staffInput(journal, { line: 'Task', key: other, read: sent.read, move: 'next', input: {} })).state
    const pending = (yield* drop(journal, working)).state
    const paused = (yield* observeSession(journal, pending, session.key, 'Paused')).state
    const ended = yield* observeSession(journal, paused, session.key, 'Ended')
    expect(ended.following).toMatchObject([{ key: taskKey, move: 'close' }, { key: other, move: 'restart' }])
    expect(ended.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
    expect(ended.state.tasks.get(other)?.phase._tag).toBe('Sent')
    expect(Result.isFailure(fold([ended.event, ended.following[0]!], paused, journalGuidance(journal).snapshot()))).toBe(true)
    expect(Result.getOrThrow(fold([ended.event, ...ended.following], paused, journalGuidance(journal).snapshot()))).toEqual(ended.state)
    const events = (yield* journal.eventsAfter(ReadPosition.make(0))).filter((event) => event.number <= paused.read)
    const page = Result.getOrThrow(openPageProject({
      ...Schema.encodeSync(Schema.Struct({ project: Projection, events: StoredEvents }))({ project: paused, events }),
      guidance: [...journalGuidance(journal).snapshot()].map(([key, value]) => ({
        key, value: Schema.encodeSync(ProposalValue)(value),
      })),
    }, () => {}))
    const payload = yield* projectEvents(journal, paused.read)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => payload.json())))).toEqual(ended.state)
    expect(yield* readOpenProject(journal)).toEqual(ended.state)
  })))),
)
