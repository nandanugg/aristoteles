// The owner approves targets at activation and may approve more later with the same
// `Project.next` act. A task may open against a declared target, but its report is
// admitted only against the target set the project approves now.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { join, resolve } from 'node:path'
import { Authority } from '../../../actions/project.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { sendTask } from '../../../actions/task.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptDirection, activateTasks, artifactQuote, begin, draftFor, resultInput, send } from '../../../../src/store/task.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import { ContextValue, Direction, Name, TaskKey, type Project } from '../../../schema/project.ts'
import { readTrace, registeredChecks } from './driver.ts'

const kinds = ['success', 'fault', 'mutant'] as const

test('target admission replays success, fault and mutant witnesses against the engine', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    expect(registeredChecks(resolve(import.meta.dir, '../../../..'))).toContain('targetAdmission')
    const traces = kinds.map((kind) => ({
      kind,
      trace: readTrace(
        join(import.meta.dir, 'traces', 'targetAdmission-' + kind + '.itf.json.gz'), 'targetAdmission', kind,
      ),
    }))
    expect(new Set(traces.map(({ trace }) => trace.modelRevision)).size).toBe(1)
    for (const { kind, trace } of traces) {
      expect(trace.states.length).toBeGreaterThan(1)
      const last = trace.states[trace.states.length - 1]!.state as {
        readonly approved: readonly number[]
        readonly late: readonly number[]
        readonly lost: readonly number[]
        readonly writes: readonly number[]
        readonly refused: readonly number[]
      }
      if (kind === 'success') {
        expect(last.approved).toContain(11)
        expect(last.writes).toContain(11)
      }
      if (kind === 'fault') {
        expect(last.refused).toContain(10)
        expect(last.refused).toContain(12)
        expect(last.lost).toContain(12)
      }
      if (kind === 'mutant') {
        expect(last.late).toContain(13)
        expect(last.writes).toContain(13)
      }
    }
    // Replay Active -> Active approval, dropping an approved target (replaceApproval),
    // and refusing an undeclared late target (what the mutant allows).
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const withThree = Schema.decodeUnknownSync(Direction)({
      ...Schema.encodeSync(Direction)(declared),
      targets: [...declared.targets, { name: 'Ledger', summary: 'The ledger write', access: 'Write', count: 'One' }],
    })
    const active = yield* activateTasks(journal, opened.state, withThree, [Name.make('Source'), Name.make('Report')])
    // Active -> Active keeps Active and updates targets.
    const activeUpdated = yield* approveTargets(journal, active, ['Source', 'Report', 'Ledger'])
    expect(activeUpdated.state.phase._tag).toBe('Active')
    // Undeclared target 13 ("Ghost") is refused on post-activation approval (mutant allows it).
    const ghost = yield* Effect.result(approveTargets(journal, activeUpdated.state, ['Source', 'Ghost']))
    if (ghost._tag !== 'Failure') throw new Error('Undeclared target must be refused')
    expect(ghost.failure.code).toBe('InvalidInput')
    // Start work, then drop Ledger (replaceApproval): a write citing Ledger is now refused.
    const started = yield* startWork(journal, activeUpdated.state)
    const dropped = yield* approveTargets(journal, started.state, ['Source', 'Report'])
    expect(dropped.state.phase._tag).toBe('Started')
    const { key, project } = yield* nameTarget(journal, dropped.state, 'Ledger')
    const report = { ...resultInput(project.read, 7, 1, 'Partly'), key }
    const refused = yield* Effect.result(staffInput(journal, { ...report, input: { ...(report.input as object),
      found: { _tag: 'Partly', evidence: [{ ...artifactQuote, source: { _tag: 'Target', name: Name.make('Ledger') } }] },
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } } as never))
    if (refused._tag !== 'Failure') throw new Error('Dropped target must be refused')
    expect(refused.failure.code).toBe('InvalidInput')
  })))))

const declared = Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(direction),
  targets: [
    { name: 'Source', summary: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Report', summary: 'The published report', access: 'Write', count: 'One' },
  ],
})
const approveTargets = (
  journal: Parameters<typeof ownerInput>[0], project: Project, targets: readonly string[],
  read = project.read,
) => ownerInput(journal, { read, line: 'Project', move: 'next',
  input: { targets: targets.map((name) => Name.make(name)) } })
// A working project that approved only the named targets at activation, with its first
// task sent and begun.
const working = (
  journal: Parameters<typeof send>[0], approved: readonly string[],
) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, declared, approved.map((name) => Name.make(name)))
  const started = yield* startWork(journal, active)
  const sent = yield* send(journal, started.state.read)
  return (yield* begin(journal, sent.state.read)).state
})
// Open one more task naming a declared target.
const nameTarget = (
  journal: Parameters<typeof send>[0], project: Project, named: string,
) => Effect.gen(function* () {
  const key = TaskKey.make('task:target')
  const { key: _key, ...base } = draftFor(project)
  const draft = { ...base, facts: [{ name: Name.make(named), value: ContextValue.make('shared') }] }
  const fresh = yield* readOpenProject(journal)
  yield* sendTask(journal, key, fresh.read, draft).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
  const started = yield* staffInput(journal, {
    read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
  })
  return { key, project: started.state }
})

test('a declared target is admitted to a task report only after the owner approves it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    // Source is approved at activation; Report is declared but not approved.
    const project0 = yield* working(journal, ['Source'])
    const { key, project } = yield* nameTarget(journal, project0, 'Report')
    // The task names a declared target, but the project does not approve it yet.
    const refused = yield* Effect.result(staffInput(journal, { ...resultInput(project.read, 7, 1, 'Partly'), key }))
    if (refused._tag !== 'Failure') throw new Error('The report must be refused before approval')
    expect(refused.failure.code).toBe('InvalidInput')
    // Accepting a direction changes the declared set without a Project.apply: the old read
    // cannot approve its targets.
    const revised = Schema.decodeUnknownSync(Direction)({
      ...Schema.encodeSync(Direction)(declared),
      targets: [...declared.targets, { name: 'Ledger', summary: 'The ledger write', access: 'Write', count: 'One' }],
    })
    const accepted = yield* acceptDirection(journal, project, revised)
    const stale = yield* Effect.result(approveTargets(journal, accepted, ['Source', 'Report'], project.read))
    if (stale._tag !== 'Failure') throw new Error('The approval must be stale after a direction acceptance')
    expect(stale.failure.code).toBe('Stale')
    const approved = yield* approveTargets(journal, accepted, ['Source', 'Report'])
    // Work had started, so the approval lands on Started and keeps that phase.
    const phase = approved.state.phase
    if (phase._tag !== 'Started' && phase._tag !== 'Active') throw new Error('The project stays open')
    expect(phase._tag).toBe('Started')
    expect(phase.targets).toEqual([Name.make('Source'), Name.make('Report')])
    const report = { ...resultInput(approved.state.read, 7, 1, 'Partly'), key }
    const reported = yield* staffInput(journal, { ...report, input: { ...(report.input as object),
      found: { _tag: 'Partly', evidence: [{ ...artifactQuote, source: { _tag: 'Target', name: Name.make('Report') } }] },
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } } as never)
    expect(reported.state.tasks.get(key)!.phase._tag).toBe('ReadyToReview')
  })))))

test('a Read target is refused for a write even when the owner approves it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project0 = yield* working(journal, ['Source'])
    const { key, project } = yield* nameTarget(journal, project0, 'Source')
    // A write result names its Read target and cites it: the write itself is refused.
    const report = { ...resultInput(project.read, 7, 1), key }
    const refused = yield* Effect.result(staffInput(journal, { ...report, input: {
      ...(report.input as object),
      found: { _tag: 'Partly', evidence: [{ ...artifactQuote,
        source: { _tag: 'Target', name: Name.make('Source') } }] },
      files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } } as never))
    if (refused._tag !== 'Failure') throw new Error('The write to a Read target must be refused')
    expect(refused.failure.code).toBe('InvalidInput')
    expect(String(refused.failure.why)).toContain('Read')
  })))))
