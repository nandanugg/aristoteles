// The dropPause witness: a paused session holds the pending drop, the staff sees the
// request at its next interaction, and the engine closes the task only after the reset
// or the confirmed session end. The mutant lets the paused attempt report.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { artifactQuote, resultInput, toWorking } from '../../../../src/store/task.probe.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { ReadPosition, type Project } from '../../../schema/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'dropPause'
const taskKeyOf = (project: Project) => [...project.tasks.keys()][0]!
const nameOf = (event: { line: string, from: string | null, move: string, input: unknown }): string | undefined => {
  if (event.line === 'Task' && event.move === 'stop' && event.from === 'Working') return 'Request'
  if (event.line === 'Task' && event.move === 'next' && event.from === 'Working') return 'Report'
  if (event.line === 'Task' && event.move === 'stopped') return 'Stop'
  if (event.line === 'Task' && event.move === 'close') return 'Close'
  if (event.line === 'Session' && (event.input as { observed?: { _tag?: string } }).observed?._tag === 'Ended') return 'End'
  return undefined
}

type Shot = { readonly task: string, readonly session: string, readonly journal: readonly string[], readonly saw: readonly string[] }

for (const kind of ['success', 'fault', 'mutant'] as const) test('drop pause witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const working = (yield* toWorking(journal)).state
    const baseline = ReadPosition.make(working.read)
    let current = working
    expectConsistent(current)
    const saw = new Set<string>()
    const observe = () => Effect.promise(async (): Promise<Shot> => {
      const project = await Effect.runPromise(readOpenProject(journal))
      const task = project.tasks.get([...project.tasks.keys()][0]!)
      if (!task) throw new Error('Missing the working task')
      const phase = task.phase
      return {
        task: phase._tag === 'ReadyToReview' || phase._tag === 'Reviewing' ? 'Reported' : phase._tag,
        session: project.sessions.get(session.key)?._tag ?? 'Missing',
        journal: ['Pickup', ...(await Effect.runPromise(journal.eventsAfter(baseline)))
          .flatMap((event) => nameOf(event) ?? [])],
        saw: [...saw].sort(),
      }
    })
    expect(yield* observe()).toEqual(trace.states[0]!.state as unknown as Shot)
    for (const step of trace.states.slice(1)) {
      const expected = step.state as unknown as Shot
      const before = yield* observe()
      switch (step.action) {
        case '': break
        case 'request':
          current = (yield* ownerInput(journal, { line: 'Task', key: taskKeyOf(current), read: current.read,
            move: 'drop', input: { why: 'The intended work has changed.' } })).state
          break
        case 'availability':
          if (expected.session !== 'Paused' && expected.session !== 'Live' && expected.session !== 'Ended')
            throw new Error('Unknown session state in the pause witness')
          current = (yield* observeSession(journal, current, session.key, expected.session)).state
          break
        case 'interaction':
          if (expected.session === 'Paused') {
            const outcome = yield* Effect.result(staffInput(journal, resultInput(current.read)))
            if (Result.isSuccess(outcome)) throw new Error('The paused attempt wrote a report')
            if (kind === 'mutant' && expected.task === 'Reported') {
              expect(before).toEqual({ ...expected, task: 'Requested', journal: ['Pickup', 'Request'] })
              expect(yield* observe()).toEqual(before)
              return
            }
            saw.add('PausedHold')
          } else {
            const step_ = yield* waitOnProject(journal, Effect.succeed(session.key), current.read)
            expect(step_.step).toMatchObject({ _tag: 'Available', for: 'Stop' })
            saw.add('Notice')
          }
          break
        case 'confirm':
          current = (yield* staffInput(journal, { line: 'Task', key: taskKeyOf(current), read: current.read,
            move: 'stopped', input: { _tag: 'Work', attempt: 1,
            found: { _tag: 'NotStarted', evidence: [artifactQuote] } } })).state
          break
        case 'end':
          current = (yield* observeSession(journal, current, session.key, 'Ended')).state
          break
        default: throw new Error('Unknown drop pause action: ' + step.action)
      }
      expectConsistent(current)
      expect(yield* observe()).toEqual(expected)
    }
    if (kind === 'success') expect(yield* observe()).toMatchObject({ task: 'Dropped', session: 'Live' })
    if (kind === 'fault') expect(yield* observe()).toMatchObject({ task: 'Requested', session: 'Paused' })
  }))),
))

test('drop pause witness — an ended session closes without a stop', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = (yield* toWorking(journal)).state
    const baseline = ReadPosition.make(working.read)
    const requested = (yield* ownerInput(journal, { line: 'Task', key: taskKeyOf(working), read: working.read,
      move: 'drop', input: { why: 'The intended work has changed.' } })).state
    const paused = (yield* observeSession(journal, requested, session.key, 'Paused')).state
    const ended = (yield* observeSession(journal, paused, session.key, 'Ended')).state
    expect(ended.tasks.get(taskKeyOf(working))?.phase._tag).toBe('Dropped')
    expect(['Pickup', ...(yield* journal.eventsAfter(baseline)).flatMap((event) => nameOf(event) ?? [])])
      .toEqual(['Pickup', 'Request', 'End', 'Close'])
  }))),
))
