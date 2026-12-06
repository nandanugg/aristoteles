// The runBasis witness: a run's change set names each item once. A changed item gets one part,
// an unchanged item is carried from the basis run's Done result with no task, and the parent
// review collects both. The guards refuse a duplicate part, a fresh task for an unchanged
// item, a carry with no basis, a carry from a basis that is not Done, and an early collection.
// Each witness action is driven against the real task commands; the environment actions
// (markBasisNotDone, dropBasis) select the basis of the refusal that follows them.
import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { collectParts } from '../../../state/parent-review.ts'
import { Direction, TaskKey, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'runBasis'
const kinds = ['success', 'fault', 'mutant'] as const
const itemFacts = (item: string, version?: string) => [
  { name: 'Item', value: item },
  ...(version === undefined ? [] : [{ name: 'Version', value: version }]),
]
const part = (task: Of<typeof TaskKey>, item: string, version?: string, name = 'Item ' + item) => ({
  task, name, goal: 'Do ' + item + '.', role: host.key,
  order: { _tag: 'Independent' as const }, why: 'One item.', facts: itemFacts(item, version),
})
const plan = (...parts: readonly ReturnType<typeof part>[]) => ({
  why: 'The change set names each item once.',
  reviewFit: 'One review reads the changed and carried items together.',
  parts,
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

type ModelState = {
  readonly basis: string
  readonly basisDone: ReadonlyMap<number, boolean>
  readonly carried: ReadonlyMap<number, string>
  readonly parts: ReadonlyMap<number, number>
  readonly tasks: readonly number[]
  readonly review: readonly number[]
  readonly refused: readonly number[]
  readonly items: readonly number[]
}
const model = (step: { readonly state: unknown }): ModelState => step.state as ModelState

const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, name: 'Refresh the deliverable', summary: 'Refresh each item and report it.',
    text: 'Work the item the change set names.', standards: [], facts: ['Item', 'Version', 'basis'],
    stages: [
      { ...direction.stages[0], name: 'Change set', work: 'Compute the change set and report each item.' },
      { ...direction.stages[0], name: 'Work', work: 'Do the changed item.' },
    ],
  })
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state, selected))).state
})

const openRun = (journal: Journal, project: Project, key: Of<typeof TaskKey>, basis: string | undefined,
  ...parts: readonly ReturnType<typeof part>[]) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, key)
  return yield* ownerInput(journal, {
    line: 'Task', key, read: project.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft, name: 'Replay run', goal: 'Refresh the changed items.',
      facts: basis === undefined ? [] : [{ name: 'basis', value: basis }], partition: plan(...parts),
    },
  })
})

const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, item: string) => Effect.gen(function* () {
  const started = (yield* staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} })).state
  const running = started.tasks.get(key)?.phase
  if (running?._tag !== 'Working') throw new Error('Expected the part to run')
  const reported = (yield* staffInput(journal, {
    ...line(key), read: started.read, move: 'next',
    input: {
      attempt: Number(running.attempt.number), summary: 'Finished ' + item,
      files: [{ path: 'artifact-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
    },
  })).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const assigned = (yield* startChild(journal, ready, key, session, 'Review')).state
  return (yield* submit(journal, { ...line(key), read: assigned.read, move: 'review', input: { facts: { outcomes: [], findings: [] } } })
    .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line(key))) }))).state
})

const reviewParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string, text: string) =>
  Effect.gen(function* () {
    const phase = project.tasks.get(key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Waiting')
      throw new Error('Expected the parent to collect its parts')
    const task = project.tasks.get(key)
    if (!task) throw new Error('Missing the parent')
    const criterion = { _tag: 'Direction' as const, name: task.direction.value.name, text: task.direction.value.text }
    const evidence = { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text, source: { _tag: 'None' as const }, target: { _tag: 'None' as const } }
    const assigned = (yield* startChild(journal, project, key, session, 'Review')).state
    return (yield* submit(journal, { ...line(key), read: assigned.read, move: 'review',
      input: { facts: { outcomes: [{ _tag: 'Holds', criterion, evidence }], findings: [] } } })
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line(key))) }))).state
  })

// Two basis runs: one Done, one still reviewing (not Done), plus the item keys they hold.
const bases = (journal: Journal, project: Project) => Effect.gen(function* () {
  const done = TaskKey.make('task:basis-done')
  const open = TaskKey.make('task:basis-open')
  const doneA = TaskKey.make('task:basis-done-a')
  const doneB = TaskKey.make('task:basis-done-b')
  const openA = TaskKey.make('task:basis-open-a')
  const openB = TaskKey.make('task:basis-open-b')
  let p = (yield* openRun(journal, project, done, undefined, part(doneA, 'A', '1'), part(doneB, 'B'))).state
  p = yield* finishPart(journal, p, doneA, 'basis-A')
  p = yield* finishPart(journal, p, doneB, 'basis-B')
  p = yield* reviewParent(journal, p, done, 'artifact-basis-B', 'basis-B')
  p = (yield* openRun(journal, p, open, undefined, part(openA, 'A', '1'), part(openB, 'B'))).state
  p = yield* finishPart(journal, p, openA, 'open-A')
  p = yield* finishPart(journal, p, openB, 'open-B')
  return { project: p, done, open, doneB }
})

type Env = {
  readonly basis: 'Done' | 'Open' | 'Missing'
  readonly doneKey: Of<typeof TaskKey>
  readonly openKey: Of<typeof TaskKey>
  readonly b: Of<typeof TaskKey>
}

// One witness action against the real commands. A refusal returns the model refusal number it
// proves; a success returns undefined.
const drive = (journal: Journal, project: Project, action: string, env: Env, key: Of<typeof TaskKey>,
  a: Of<typeof TaskKey>, mutant: boolean) =>
  Effect.gen(function* () {
    const refusal = (result: Result.Result<unknown, { why: unknown }>): number | undefined => {
      if (Result.isSuccess(result)) return undefined
      const why = String(result.failure.why)
      if (why.includes('duplicate item')) return 6
      if (why.includes('unchanged item keeps its basis key')) return 4
      if (why.includes('basis run is not Done')) return 5
      if (why.includes('current Done basis run')) return 3
      throw new Error('Unmapped refusal: ' + why)
    }
    // Most actions concern the change set, so they run against the Done basis. Only the two
    // carry refusals replay the environment their witness state names.
    const opened = (parts: readonly ReturnType<typeof part>[], use: Env['basis'] = 'Done') =>
      Effect.result(openRun(journal, project, key, use === 'Missing' ? 'task:gone'
        : use === 'Done' ? env.doneKey : env.openKey, ...parts))
    switch (action) {
      case 'carry': {
        const result = yield* opened([part(a, 'A', '2'), part(env.b, 'B')])
        const state = Result.getOrThrow(result).state
        expectConsistent(state)
        const run = state.tasks.get(key)
        if (run?.work._tag !== 'Parent') throw new Error('Expected the run to split')
        expect(run.work.previous).toContain(env.b)
        return undefined
      }
      case 'generate': {
        const state = Result.getOrThrow(yield* opened([part(a, 'A', '2')])).state
        expectConsistent(state)
        expect(state.tasks.get(a)?.phase._tag).toBe('Sent')
        return undefined
      }
      case 'collectEarly': {
        const state = Result.getOrThrow(yield* opened([part(a, 'A', '2')])).state
        const run = state.tasks.get(key)
        if (!run) throw new Error('Missing the run')
        const collected = collectParts(state, run, state.read)
        expect(Result.isFailure(collected)).toBe(true)
        return 7
      }
      case 'newTaskForUnchanged': {
        const fresh = TaskKey.make('task:fresh-b-' + String(key).split(':').at(-1))
        const result = yield* opened([part(a, 'A', '2'), part(fresh, 'B')])
        if (mutant && Result.isSuccess(result)) return undefined
        return refusal(result)
      }
      case 'collect': {
        let state = Result.getOrThrow(yield* opened([part(a, 'A', '2'), part(env.b, 'B')])).state
        state = yield* finishPart(journal, state, a, 'A2')
        state = yield* reviewParent(journal, state, key, 'artifact-A2', 'A2')
        const run = state.tasks.get(key)
        if (run?.phase._tag !== 'Done' || run.phase.result._tag !== 'CollectedResults')
          throw new Error('Expected the run to collect')
        expect(run.phase.result.results.map(({ task }) => task)).toEqual([a, env.b])
        return undefined
      }
      case 'duplicatePart': {
        const duplicate = TaskKey.make('task:duplicate-' + String(key).split(':').at(-1))
        return refusal(yield* opened([part(a, 'A', '2'), part(duplicate, 'A', '2')]))
      }
      case 'carryNotDone': {
        return refusal(yield* opened([part(a, 'A', '2'), part(env.b, 'B')], env.basis))
      }
      case 'carryWithoutBasis': {
        return refusal(yield* opened([part(a, 'A', '2'), part(env.b, 'B')], env.basis))
      }
      case 'acceptUnchanged': {
        const fresh = TaskKey.make('task:mutant-b-' + String(key).split(':').at(-1))
        const result = yield* opened([part(a, 'A', '2'), part(fresh, 'B')])
        // The mutant accepts the unchanged item as fresh work; the engine still refuses it.
        expect(Result.isFailure(result)).toBe(true)
        return 4
      }
      case 'markBasisNotDone':
      case 'dropBasis':
        // The environment of the refusal that follows; the trace's state selects it.
        return undefined
      default:
        throw new Error('Unknown run basis witness action: ' + action)
    }
  })

for (const kind of kinds) test('run basis witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const setup = yield* bases(journal, yield* projectFor(journal))
    let project = setup.project
    const refused = new Set<number>()
    let collected = false
    let mutantRefused = false
    for (const [index, step] of trace.states.slice(1).entries()) {
      if (step.action === '') continue
      const state = model(step)
      const env: Env = {
        basis: state.basis === 'Missing' ? 'Missing'
          : state.basisDone.get(2) ? 'Done' : 'Open',
        doneKey: setup.done, openKey: setup.open, b: setup.doneB,
      }
      const key = TaskKey.make('task:replay-' + kind + '-' + index)
      const a = TaskKey.make('task:item-a-' + kind + '-' + index)
      const outcome = yield* drive(journal, project, step.action, env, key, a, kind === 'mutant')
      if (outcome !== undefined) {
        refused.add(outcome)
        if (step.action === 'acceptUnchanged') mutantRefused = true
      }
      if (step.action === 'collect') collected = true
      // Every action opens its own run; re-read so the next action sees the new read position.
      project = yield* readOpenProject(journal)
      expectConsistent(project)
    }
    const final = model(trace.states.at(-1)!)
    if (kind === 'success') {
      expect(collected).toBe(true)
      expect([...final.review].sort()).toEqual([...final.items].sort())
    }
    if (kind === 'fault') expect([...refused].sort()).toEqual([...final.refused].sort())
    if (kind === 'mutant') {
      expect(mutantRefused).toBe(true)
      expect(final.parts.get(2)).toBe(1)
      expect(final.tasks).toContain(2)
    }
  })))))
