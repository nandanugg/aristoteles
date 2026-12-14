// The runBasis witness: a run's change set names each item once by its facts. A changed item
// gets one fresh part even when its facts match the basis item; an unchanged item is carried
// from the basis run's Done result with no task, and the parent review collects both. The guards
// refuse a duplicate part, an item both carried and changed, a carry with no basis, a carry from
// a basis that is not Done, and an early collection. Each witness action is driven against the
// real task commands; the environment actions (markBasisNotDone, dropBasis) select the basis of
// the refusal that follows them.
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { direction, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { activateTasks, draftFor, reviewAs } from '../../../../src/store/task.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { collectParts } from '../../../state/parent-review.ts'
import { ConcurrencyLimit, Direction, Label, ShortAnswer, TaskKey, TokenCount, type Of, type Project } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readTrace } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const check = 'runBasis'
const kinds = ['success', 'fault', 'mutant'] as const
const itemLabel = (item: string) => Schema.decodeUnknownSync(Label)({ name: 'Item', value: item })
const modeLabel = Schema.decodeUnknownSync(Label)({ name: 'mode', value: 'incremental' })
const runBudget = { tokens: { _tag: 'Limited' as const, max: TokenCount.make(1000) }, minutes: { _tag: 'Unlimited' as const } }
const part = (task: Of<typeof TaskKey>, item: string, name = 'Item ' + item) => ({
  task, name, summary: { lead: 'Do ' + item + '.', points: ['Do ' + item + '.'] }, brief: 'Do ' + item + '.', stage: 'Work',
  reviewer: 'role:pipeline',
  labels: [itemLabel(item)], artifact: { _tag: 'None' as const },
  order: { _tag: 'Independent' as const }, why: 'One item.',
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
    ...direction, name: 'Refresh the deliverable', summary: { lead: 'Refresh each item and report it.', points: ['Each item is reported with its evidence.'] },
    brief: 'Work the item the change set names.', standards: [], labels: ['Item', 'mode'],
    ...stagesAndRelations(direction, [
      { name: 'Change set', role: direction.stages[0]!.role, brief: 'Compute the change set and report each item.' },
      { name: 'Work', role: direction.stages[0]!.role, brief: 'Do the changed item.' },
    ]),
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
      _tag: 'Partition', ...draft, name: 'Replay run', summary: { lead: 'Refresh the changed items.', points: ['Refresh the changed items.'] }, brief: 'Refresh the changed items.',
      labels: [modeLabel], artifact: { _tag: 'None' },
      run: { _tag: 'Run', basis: basis === undefined ? { _tag: 'None' } : { _tag: 'Previous', task: basis },
        budget: runBudget, concurrency: ConcurrencyLimit.make(2) },
      partition: plan(...parts),
    },
  })
})

const revision = (ref: string) => ({ _tag: 'Revision' as const, ref: ShortAnswer.make(ref) })
const snapshot = (file: string, text: string) => ({
  _tag: 'Snapshot' as const,
  evidence: { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text } },
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, item: string,
  state: unknown = revision('v-' + item)) => Effect.gen(function* () {
  const started = (yield* staffInput(journal, { ...line(key), read: project.read, move: 'next', input: {} })).state
  const running = started.tasks.get(key)?.phase
  if (running?._tag !== 'Working') throw new Error('Expected the part to run')
  const reported = (yield* staffInput(journal, {
    ...line(key), read: started.read, move: 'next',
    input: {
      attempt: Number(running.attempt.number), answer: 'Finished ' + item, state,
      files: [{ path: 'output-' + item, image: { _tag: 'Present', contents: item }, changed: [{ first: 1, last: 1 }] }],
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
    const criterion = { _tag: 'Direction' as const, name: task.direction.value.name, brief: task.direction.value.brief }
    const evidence = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text } }
    const assigned = (yield* startChild(journal, project, key, session, 'Review')).state
    return (yield* submit(journal, { ...line(key), read: assigned.read, move: 'review',
      input: { facts: { outcomes: [{ _tag: 'Holds', criterion, evidence }], findings: [] } } })
      .pipe(Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(assigned, line(key))) }))).state
  })

// Two basis runs: one Done with A and B Done and C dropped, one still reviewing (not Done),
// plus the item keys they hold.
const bases = (journal: Journal, project: Project) => Effect.gen(function* () {
  const done = TaskKey.make('task:basis-done')
  const open = TaskKey.make('task:basis-open')
  const doneA = TaskKey.make('task:basis-done-a')
  const doneB = TaskKey.make('task:basis-done-b')
  const doneC = TaskKey.make('task:basis-done-c')
  const openA = TaskKey.make('task:basis-open-a')
  const openB = TaskKey.make('task:basis-open-b')
  let p = (yield* openRun(journal, project, done, undefined, part(doneA, 'A'), part(doneB, 'B'), part(doneC, 'C'))).state
  p = (yield* staffInput(journal, { ...line(doneC), read: p.read, move: 'drop',
    input: { why: 'This item is out of the basis.', found: { _tag: 'None' } } })).state
  p = yield* finishPart(journal, p, doneA, 'basis-A', revision('basis-A'))
  p = yield* finishPart(journal, p, doneB, 'basis-B', snapshot('output-basis-B', 'basis-B'))
  p = yield* reviewParent(journal, p, done, 'output-basis-B', 'basis-B')
  p = (yield* openRun(journal, p, open, undefined, part(openA, 'A'), part(openB, 'B'))).state
  p = yield* finishPart(journal, p, openA, 'open-A')
  p = yield* finishPart(journal, p, openB, 'open-B')
  return { project: p, done, open, doneA, doneB }
})

type Env = {
  readonly doneKey: Of<typeof TaskKey>
  readonly openKey: Of<typeof TaskKey>
  readonly a: Of<typeof TaskKey>
  readonly b: Of<typeof TaskKey>
}

// One witness action against the real commands. A refusal returns the model refusal number it
// proves; a success returns undefined.
const drive = (journal: Journal, project: Project, action: string, env: Env, key: Of<typeof TaskKey>,
  a: Of<typeof TaskKey>) =>
  Effect.gen(function* () {
    const refusal = (result: Result.Result<unknown, { why: unknown }>): number | undefined => {
      if (Result.isSuccess(result)) return undefined
      const why = String(result.failure.why)
      if (why.includes('duplicate item')) return 6
      if (why.includes('both carried and changed')) return 8
      if (why.includes('basis run is not Done')) return 5
      if (why.includes('current Done basis run')) return 3
      throw new Error('Unmapped refusal: ' + why)
    }
    // Most actions concern the change set, so they run against the Done basis. Only the two
    // carry refusals replay a missing or unfinished basis.
    const opened = (parts: readonly ReturnType<typeof part>[], use: 'Done' | 'Open' | 'Missing' = 'Done') =>
      Effect.result(openRun(journal, project, key, use === 'Missing' ? 'task:gone'
        : use === 'Done' ? env.doneKey : env.openKey, ...parts))
    switch (action) {
      case 'generate': {
        const state = Result.getOrThrow(yield* opened([part(a, 'A')])).state
        expectConsistent(state)
        const run = state.tasks.get(key)
        if (run?.work._tag !== 'Parent') throw new Error('Expected the run to split')
        const stored = run.work.partition.parts[0]
        if (!stored) throw new Error('Expected one stored part')
        expect('labels' in stored).toBe(false)
        expect('artifact' in stored).toBe(false)
        const child = state.tasks.get(a)
        expect(child?.labels).toEqual(expect.arrayContaining([{ name: 'Item', value: 'A' }, { name: 'mode', value: 'incremental' }]))
        expect(child?.artifact).toEqual({ _tag: 'None' })
        expect(child?.phase._tag).toBe('Sent')
        return undefined
      }
      case 'carry': {
        const state = Result.getOrThrow(yield* opened([part(a, 'A'), part(env.b, 'B')])).state
        expectConsistent(state)
        const run = state.tasks.get(key)
        if (run?.work._tag !== 'Parent') throw new Error('Expected the run to split')
        expect(run.work.previous).toContain(env.b)
        return undefined
      }
      case 'changeWithoutCarry': {
        const fresh = TaskKey.make('task:fresh-b-' + String(key).split(':').at(-1))
        const state = Result.getOrThrow(yield* opened([part(a, 'A'), part(fresh, 'B')])).state
        expectConsistent(state)
        expect(state.tasks.get(fresh)?.phase._tag).toBe('Sent')
        return undefined
      }
      case 'duplicatePart': {
        const duplicate = TaskKey.make('task:duplicate-' + String(key).split(':').at(-1))
        return refusal(yield* opened([part(a, 'A'), part(duplicate, 'A')]))
      }
      case 'refuseCarryAndChange':
      case 'acceptCarryAndChange': {
        const fresh = TaskKey.make('task:mutant-b-' + String(key).split(':').at(-1))
        const result = yield* opened([part(env.b, 'B'), part(fresh, 'B')])
        // The mutant accepts the item as carried and fresh; the engine still refuses it.
        expect(Result.isFailure(result)).toBe(true)
        return 8
      }
      case 'collectEarly': {
        const state = Result.getOrThrow(yield* opened([part(a, 'A')])).state
        const run = state.tasks.get(key)
        if (!run) throw new Error('Missing the run')
        const collected = collectParts(state, run, state.read, [], journalGuidance(journal).snapshot())
        expect(Result.isFailure(collected)).toBe(true)
        return 7
      }
      case 'collect': {
        let state = Result.getOrThrow(yield* opened([part(a, 'A'), part(env.b, 'B')])).state
        state = yield* finishPart(journal, state, a, 'A2', revision('A2'))
        state = yield* reviewParent(journal, state, key, 'output-A2', 'A2')
        const run = state.tasks.get(key)
        if (run?.phase._tag !== 'Done' || run.phase.result._tag !== 'CollectedResults')
          throw new Error('Expected the run to collect')
        expect(run.phase.result.results.map(({ task }) => task)).toEqual([a, env.b])
        const [first, second] = run.phase.result.results
        const firstResult = first && state.tasks.get(first.task)?.phase
        expect(firstResult?._tag === 'Done' && firstResult.result._tag === 'Attempt' ? firstResult.result.state : undefined)
          .toEqual(revision('A2'))
        const secondResult = second && state.tasks.get(second.task)?.phase
        expect(secondResult?._tag === 'Done' && secondResult.result._tag === 'Attempt' ? secondResult.result.state._tag : undefined)
          .toBe('Snapshot')
        return undefined
      }
      case 'carryNotDone': {
        return refusal(yield* opened([part(a, 'A'), part(env.b, 'B')], 'Open'))
      }
      case 'carryWithoutBasis': {
        return refusal(yield* opened([part(a, 'A'), part(env.b, 'B')], 'Missing'))
      }
      case 'carryAll':
      case 'collectAll': {
        const state = Result.getOrThrow(yield* opened([part(env.a, 'A'), part(env.b, 'B')])).state
        expectConsistent(state)
        const run = state.tasks.get(key)
        if (run?.work._tag !== 'Parent') throw new Error('Expected the run to split')
        expect(run.work.partition.parts).toEqual([])
        expect(run.work.previous).toEqual(expect.arrayContaining([env.a, env.b]))
        if (run.phase._tag !== 'Reviewing' || run.phase.result._tag !== 'CollectedResults')
          throw new Error('Expected the all-carried run to collect at once')
        expect(run.phase.result.results.map(({ task }) => task)).toEqual([env.a, env.b])
        return undefined
      }
      case 'nextRound':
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
      const env: Env = {
        doneKey: setup.done, openKey: setup.open, a: setup.doneA, b: setup.doneB,
      }
      const key = TaskKey.make('task:replay-' + kind + '-' + index)
      const a = TaskKey.make('task:item-a-' + kind + '-' + index)
      const outcome = yield* drive(journal, project, step.action, env, key, a)
      if (outcome !== undefined) {
        refused.add(outcome)
        if (step.action === 'acceptCarryAndChange') mutantRefused = true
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

test('a snapshot state is validated like a finding and a changed part keeps its labels', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* bases(journal, yield* projectFor(journal)).pipe(Effect.map(({ project }) => project))
    const run = TaskKey.make('task:state-run')
    const item = TaskKey.make('task:state-item')
    project = (yield* openRun(journal, project, run, undefined, part(item, 'A'))).state
    const started = (yield* staffInput(journal, { ...line(item), read: project.read, move: 'next', input: {} })).state
    const running = started.tasks.get(item)?.phase
    if (running?._tag !== 'Working') throw new Error('Expected the part to run')
    const report = (state: unknown) => staffInput(journal, {
      ...line(item), read: started.read, move: 'next',
      input: {
        attempt: Number(running.attempt.number), answer: 'Observed the item', state,
        files: [{ path: 'output-state', image: { _tag: 'Present', contents: 'state' }, changed: [{ first: 1, last: 1 }] }],
      },
    })
    const invalid = yield* Effect.result(report(snapshot('output-state', 'missing text')))
    expect(invalid._tag).toBe('Failure')
    if (invalid._tag === 'Failure') expect(invalid.failure.code).toBe('InvalidEvidence')
    const reported = (yield* report(snapshot('output-state', 'state'))).state
    const ready = reported.tasks.get(item)?.phase
    expect(ready?._tag === 'ReadyToReview' && ready.result._tag === 'Attempt' ? ready.result.state._tag : undefined)
      .toBe('Snapshot')
  })))))

test('an existing child keeps its labels; a re-split with mutated labels is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    const run = TaskKey.make('task:facts-run')
    const item = TaskKey.make('task:facts-item')
    project = (yield* openRun(journal, project, run, undefined, part(item, 'A'))).state
    // The part's own labels are merged over the parent's when the child opens.
    expect(project.tasks.get(item)?.labels).toEqual(expect.arrayContaining([{ name: 'Item', value: 'A' }]))
    const fresh = TaskKey.make('task:facts-fresh')
    const resplit = yield* Effect.result(ownerInput(journal, {
      line: 'Task', key: run, read: project.read, move: 'split',
      input: plan(part(item, 'B'), part(fresh, 'C')),
    }))
    expect(resplit._tag).toBe('Failure')
    if (resplit._tag === 'Failure')
      expect(String(resplit.failure.why)).toContain('Use a fresh key for a changed part')
  })))))

test('an empty change set carries every item and collects at once', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* bases(journal, yield* projectFor(journal)).pipe(Effect.map(({ project }) => project))
    const emptyRun = TaskKey.make('task:empty-run')
    const chainRun = TaskKey.make('task:chain-run')
    const before = project.tasks.size
    project = (yield* openRun(journal, project, emptyRun, setupBasis(), part(setupA(), 'A'), part(setupB(), 'B'))).state
    const empty = project.tasks.get(emptyRun)
    if (empty?.work._tag !== 'Parent') throw new Error('Expected the empty run to be a parent')
    expect(empty.work.partition.parts).toEqual([])
    expect(empty.work.previous).toEqual([setupA(), setupB()])
    expect(empty.phase._tag).toBe('Reviewing')
    if (empty.phase._tag !== 'Reviewing' || empty.phase.result._tag !== 'CollectedResults')
      throw new Error('Expected the empty run to collect at once')
    expect(empty.phase.result.results.map(({ task }) => task)).toEqual([setupA(), setupB()])
    expect(project.tasks.size).toBe(before + 1)
    project = yield* reviewParent(journal, project, emptyRun, 'output-basis-B', 'basis-B')
    const done = project.tasks.get(emptyRun)
    expect(done?.phase._tag).toBe('Done')
    // A later run uses the all-carried Done run as its basis: its items live in the results.
    project = (yield* openRun(journal, project, chainRun, emptyRun, part(setupA(), 'A'), part(setupB(), 'B'))).state
    expect(project.tasks.get(chainRun)?.phase._tag).toBe('Reviewing')
  })))))

const setupBasis = () => TaskKey.make('task:basis-done')
const setupA = () => TaskKey.make('task:basis-done-a')
const setupB = () => TaskKey.make('task:basis-done-b')
