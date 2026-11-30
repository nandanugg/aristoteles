// The dropRequest witness: the sender's request is recorded once, a repeated request
// adds nothing, and a report after the request is refused. The mutant accepts that
// report and records a late report, so the attempt writes over the pending drop.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, artifactQuote, resultInput, send } from '../../../../src/store/task.probe.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { Direction, ReadPosition, TaskKey, taskDropRequest } from '../../../schema/project.ts'
import { readTrace } from './driver.ts'
import { picked } from './itf.probe.ts'

const check = 'dropRequest'
const taskKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const nameOf = (line: string, from: string | null, move: string): string | undefined => {
  if (line !== 'Task') return undefined
  if (from === 'Sent' && move === 'next') return 'Pickup'
  if (from === 'Sent' && move === 'drop') return 'Close'
  if (from === 'Working' && move === 'drop') return 'Request'
  if (from === 'Working' && move === 'next') return 'Report'
  if (move === 'close') return 'Close'
  return undefined
}

type Shot = { readonly task: string, readonly journal: readonly string[], readonly saw: readonly string[], readonly lateReport: boolean }

for (const kind of ['success', 'fault', 'mutant'] as const) test('drop request witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const selected = Schema.decodeUnknownSync(Direction)({
      ...direction, standards: [], stages: stages.map((name) => ({ ...direction.stages[0], name })),
    })
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
    const baseline = ReadPosition.make(active.read)
    let current = (yield* send(journal, active.read)).state
    const saw = new Set<string>()
    const observe = () => Effect.promise(async (): Promise<Shot> => {
      const project = await Effect.runPromise(readOpenProject(journal))
      const task = project.tasks.get(taskKey)
      if (!task) throw new Error('Missing the sent task')
      const phase = task.phase
      return {
        task: phase._tag === 'Working' ? (taskDropRequest(task) ? 'Requested' : 'Working')
          : phase._tag === 'ReadyToReview' ? 'Reported' : phase._tag,
        journal: (await Effect.runPromise(journal.eventsAfter(baseline)))
          .flatMap((item) => nameOf(item.line, item.from, item.move) ?? []),
        saw: [...saw].sort(),
        lateReport: false,
      }
    })
    expect(yield* observe()).toEqual(trace.states[0]!.state as unknown as Shot)
    for (const step of trace.states.slice(1)) {
      const expected = step.state as unknown as Shot
      switch (step.action) {
        case '': break
        case 'pickup':
          current = (yield* staffInput(journal, { line: 'Task', key: taskKey,
            read: current.read, move: 'next', input: {} })).state
          break
        case 'request': {
          const actor = picked(step.picks.actor)
          const input = { line: 'Task', key: taskKey, read: current.read, move: 'drop',
            input: { why: 'The sender withdraws this work.',
              found: { _tag: 'NotStarted', evidence: [artifactQuote] } } } as const
          const outcome = yield* Effect.result(actor === 'Sender' ? ownerInput(journal, input) : staffInput(journal, input))
          if (Result.isSuccess(outcome)) current = outcome.success.state
          else if (actor === 'Other') saw.add('Unauthorized')
          else saw.add('RepeatRequest')
          break
        }
        case 'report': {
          const outcome = yield* Effect.result(staffInput(journal, { ...resultInput(current.read), key: taskKey }))
          if (Result.isSuccess(outcome)) current = outcome.success.state
          else saw.add('LateReport')
          if (kind === 'mutant' && expected.task === 'Reported' && Result.isFailure(outcome)) {
            expect(yield* observe()).toEqual({ task: 'Requested', journal: ['Pickup', 'Request'],
              saw: [...saw].sort(), lateReport: false })
            return
          }
          break
        }
        default: throw new Error('Unknown drop request action: ' + step.action)
      }
      expect(yield* observe()).toEqual(expected)
    }
    if (kind === 'success') expect((yield* observe()).saw).toContain('RepeatRequest')
    if (kind === 'fault') expect((yield* observe()).saw).toEqual(['LateReport', 'RepeatRequest', 'Unauthorized'])
  }))),
))
