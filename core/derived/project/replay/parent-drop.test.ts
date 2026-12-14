// The parentDrop witness: a sender drops a collected parent whose current direct parts
// are all terminal. A part still open makes the parent unresolved and the drop is
// refused. The mutant closes the parent over the open part.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, resultInput, reviewAs } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { Direction, TaskKey, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { picked } from './itf.probe.ts'

const check = 'parentDrop'
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})
const part = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.',
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const working = project.tasks.get(key)?.phase._tag === 'Sent'
    ? (yield* staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} })).state : project
  const reported = yield* staffInput(journal, { ...resultInput(working.read), key })
  const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
  const reviewer = yield* startChild(journal, ready.state, key, session, 'Review')
  return (yield* submit(journal, { ...line(key), read: reviewer.state.read, move: 'review',
    input: { facts: { outcomes: [], findings: [] } } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(reviewer.state, line(key))) }))).state
})

type Scenario = 'Mixed' | 'Unresolved' | 'AllDone'
type Parent = 'Waiting' | 'Collected' | 'ParentDropped'
type Shot = { readonly scenario: Scenario, readonly parent: Parent, readonly refused: boolean }

const setup = (journal: Journal, scenario: Scenario) => Effect.gen(function* () {
  const project = yield* projectFor(journal)
  const { key: parent, ...draft } = draftFor(project)
  const opened = (yield* ownerInput(journal, {
    line: 'Task', key: parent, read: project.read, move: 'open',
    input: { _tag: 'Partition', ...draft, partition: plan(part('left'), part('right')) },
  })).state
  if (scenario === 'Unresolved') return { parent, state: opened }
  const left = yield* finishPart(journal, opened, part('left').task)
  if (scenario === 'AllDone') return { parent, state: yield* finishPart(journal, left, part('right').task) }
  const dropped = (yield* staffInput(journal, { ...line(part('right').task), read: left.read, move: 'drop',
    input: { why: 'The sender retired this part.' } })).state
  return { parent, state: dropped }
})

const parentOf = (
  { scenario, parent, state, refused }: { scenario: Scenario, parent: Of<typeof TaskKey>, state: Project, refused: boolean },
): Shot => {
  const phase = state.tasks.get(parent)?.phase
  if (!phase) throw new Error('Missing the parent')
  return {
    scenario,
    parent: phase._tag === 'Dropped' ? 'ParentDropped'
      : phase._tag === 'Split' ? 'Waiting' : 'Collected',
    refused,
  }
}

for (const kind of ['success', 'fault', 'mutant'] as const) test('parent drop witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const scenario = String(trace.states[0]!.state.scenario) as Scenario
    if (scenario !== 'Mixed' && scenario !== 'Unresolved' && scenario !== 'AllDone')
      throw new Error('Unknown parent drop scenario')
    const { parent, state } = yield* setup(journal, scenario)
    let current = state
    let refused = false
    const observe = () => parentOf({ scenario, parent, state: current, refused })
    expect(observe()).toEqual(trace.states[0]!.state as unknown as Shot)
    for (const step of trace.states.slice(1)) {
      if (step.action === '') continue
      if (step.action !== 'drop') throw new Error('Unknown parent drop action: ' + step.action)
      const before = observe()
      const actor = picked(step.picks.actor)
      const outcome = yield* Effect.result(actor === 'Sender'
        ? ownerInput(journal, { ...line(parent), read: current.read, move: 'drop',
            input: { why: 'The sender withdraws this parent.' } })
        : staffInput(journal, { ...line(parent), read: current.read, move: 'drop',
            input: { why: 'The sender withdraws this parent.' } }))
      if (Result.isFailure(outcome)) refused = true
      else current = outcome.success.state
      const expected = step.state as unknown as Shot
      if (kind === 'mutant' && expected.parent === 'ParentDropped' && Result.isFailure(outcome)) {
        expect(before.parent).toBe('Waiting')
        expect(observe()).toEqual({ ...expected, parent: 'Waiting', refused: true })
        return
      }
      expectConsistent(current)
      expect(observe()).toEqual(expected)
    }
    if (kind === 'success') expect(observe().parent).toBe('ParentDropped')
    if (kind === 'fault') expect(observe().refused).toBe(true)
  }))),
))
