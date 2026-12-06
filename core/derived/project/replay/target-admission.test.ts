// The owner approves targets at activation; a later direction version adds or removes
// targets through its B18 difference. An added target joins the approved set without
// replacing it, and work using a removed target is rechecked. The post-activation
// `Project.next` target approval is gone.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { join, resolve } from 'node:path'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../../../actions/task.ts'
import { create, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { acceptDirection, activateTasks, artifactQuote, draftFor, resultInput } from '../../../../src/store/task.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import {
  ApprovedFiles, ContextValue, Direction, DirectionVersion, Name, ReadPosition, Target, TaskKey,
  acceptedVersion, taskPromptCriteria, type Of, type Project,
} from '../../../schema/project.ts'
import { readTrace, registeredChecks } from './driver.ts'
import type { Journal } from '../../../services/project.ts'

const kinds = ['success', 'fault', 'mutant'] as const
type WitnessState = {
  readonly approved: readonly number[]
  readonly retired: readonly number[]
  readonly reopened: readonly number[]
  readonly refused: readonly number[]
  readonly writes: readonly number[]
}

test('target admission replays success, fault and mutant witnesses against the engine', () => {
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
    const last = trace.states[trace.states.length - 1]!.state as WitnessState
    if (kind === 'success') {
      expect(last.approved).toContain(11)
      expect(last.approved).toContain(14)
      expect(last.writes).toContain(11)
    }
    if (kind === 'fault') {
      expect(last.refused).toContain(10)
      expect(last.retired).toContain(12)
      expect(last.reopened).toContain(12)
    }
    // The mutant either replaced the approved set or skipped a removed target's recheck.
    if (kind === 'mutant')
      expect(last.writes.some((name) => !last.approved.includes(name) || last.retired.includes(name))).toBe(true)
  }
})

const declared = Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(direction),
  targets: [
    { name: 'Source', summary: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Report', summary: 'The published report', access: 'Write', count: 'One' },
  ],
})
const ledger = Schema.decodeUnknownSync(Target)({
  name: 'Ledger', summary: 'The ledger write', access: 'Write', count: 'One',
})
// Later direction versions declare the same guidance with a different target set; no
// command rules keeps the review of the target tasks to its direction criterion.
const directed = (targets: readonly (typeof declared.targets)[number][]): Direction =>
  Schema.decodeUnknownSync(Direction)({ ...Schema.encodeSync(Direction)(declared), standards: [], targets })

const approvedFiles = Schema.decodeUnknownSync(ApprovedFiles)([
  { path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' },
])

type DirectionVersionValue = Of<typeof DirectionVersion>

const latestAccepted = (project: Project): DirectionVersionValue => {
  let found: DirectionVersionValue | undefined
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (!found || version.acceptedIn > found.acceptedIn)
      found = { number: version.number, acceptedIn: version.acceptedIn, value: version.value }
  }
  if (!found) throw new Error('Missing an accepted direction')
  return found
}

const activate = (journal: Journal, targets: readonly string[]) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return (yield* activateTasks(journal, opened.state, declared, targets.map((name) => Name.make(name))))
})
const activated = (journal: Journal) => activate(journal, ['Source', 'Report'])

// Open one more task naming a declared target, and begin it.
const nameTarget = (journal: Journal, project: Project, named: string) => Effect.gen(function* () {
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
const targetQuote = (named: string) => ({
  ...artifactQuote, source: { _tag: 'Target' as const, name: Name.make(named) },
})
const reportTarget = (journal: Journal, project: Project, key: Of<typeof TaskKey>, named: string) => {
  const report = { ...resultInput(project.read, 7, 1, 'Partly'), key }
  return staffInput(journal, { ...report, input: { ...(report.input as object),
    found: { _tag: 'Partly', evidence: [targetQuote(named)] },
    files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
  } } as never)
}
// Carry a ReadyToReview task through its review to Done, citing its target in the outcome.
const finishTask = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => Effect.gen(function* () {
  const ready = (yield* recordTaskCommands(journal, key, project.read, [])).state
  const live = [...ready.sessions.values()].find((held) => held._tag === 'Live')
  if (live?._tag !== 'Live') throw new Error('Missing live review session')
  const assigned = (yield* startChild(journal, ready, key, live, 'Review')).state
  const task = assigned.tasks.get(key)!
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected an assigned review')
  const facts = {
    outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
      _tag: 'Holds' as const, criterion, evidence: targetQuote('Report'),
    })),
    findings: [],
  }
  const reviewed = yield* submit(journal, { read: assigned.read, line: 'Task', key, move: 'review',
    input: { facts } }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Review', line: 'Task', key, session: live,
      queuedIn: phase.assignment.queuedIn } as const),
  }))
  expect(reviewed.state.tasks.get(key)?.phase._tag).toBe('Done')
  return reviewed.state
})

test('Project.next is refused after activation, and a direction acceptance adds a target without replacing the set', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activated(journal)
    const next = { files: approvedFiles, targets: [Name.make('Source')] }
    const refusedActive = yield* Effect.result(ownerInput(journal, {
      read: active.read, line: 'Project', move: 'next', input: next,
    }))
    if (refusedActive._tag !== 'Failure') throw new Error('Project.next must be refused on Active')
    expect(refusedActive.failure.code).toBe('WrongMove')
    const started = (yield* startWork(journal, active)).state
    const refusedStarted = yield* Effect.result(ownerInput(journal, {
      read: started.read, line: 'Project', move: 'next', input: next,
    }))
    if (refusedStarted._tag !== 'Failure') throw new Error('Project.next must be refused on Started')
    expect(refusedStarted.failure.code).toBe('WrongMove')
    // v2 adds Ledger: its acceptance applies the target through the same diff check.
    const v2 = directed([...declared.targets, ledger])
    const accepted = yield* acceptDirection(journal, started, v2, latestAccepted(started))
    const phase = accepted.phase
    if (phase._tag !== 'Active' && phase._tag !== 'Started') throw new Error('The project stays open')
    expect(phase.targets).toContain(Name.make('Source'))
    expect(phase.targets).toContain(Name.make('Report'))
    expect(phase.targets).toContain(Name.make('Ledger'))
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(events.some((event) => event.line === 'Project' && event.move === 'apply' &&
      accepted.proposals.get(event.input.proposal)?.subject.value._tag === 'Direction')).toBe(true)
    // A write naming the newly approved target is admitted.
    const { key, project } = yield* nameTarget(journal, accepted, 'Ledger')
    const reported = yield* reportTarget(journal, project, key, 'Ledger')
    expect(reported.state.tasks.get(key)!.phase._tag).toBe('ReadyToReview')
  })))))

test('a direction acceptance removing a target rechecks Done work using it and keeps the others approved', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const started = (yield* startWork(journal, (yield* activated(journal)))).state
    const v2 = directed([...declared.targets, ledger])
    const afterAdd = yield* acceptDirection(journal, started, v2, latestAccepted(started))
    const { key, project } = yield* nameTarget(journal, afterAdd, 'Report')
    const ready = yield* reportTarget(journal, project, key, 'Report')
    expect(ready.state.tasks.get(key)!.phase._tag).toBe('ReadyToReview')
    const done = yield* finishTask(journal, ready.state, key)
    // v3 removes Report: Done work naming it is reopened, and its stale target evidence dropped.
    const v3 = directed([...declared.targets, ledger].filter(({ name }) => name !== 'Report'))
    const accepted = yield* acceptDirection(journal, done, v3, latestAccepted(done))
    const phase = accepted.phase
    if (phase._tag !== 'Active' && phase._tag !== 'Started') throw new Error('The project stays open')
    expect(phase.targets).toContain(Name.make('Source'))
    expect(phase.targets).toContain(Name.make('Ledger'))
    const rechecked = accepted.tasks.get(key)?.phase
    if (rechecked?._tag !== 'ReadyToReview' && rechecked?._tag !== 'Reviewing')
      throw new Error('The Done task must return to recheck')
    expect(rechecked.basis._tag).toBe('Recheck')
    expect(accepted.tasks.get(key)!.direction.value.targets.some(({ name }) => name === 'Report')).toBe(false)
    // The outcome cited the removed target, so it is not reused: the criterion is to check.
    if (rechecked.basis._tag === 'Recheck') expect(rechecked.basis.changed.length).toBeGreaterThan(0)
  })))))

test('a Read target is refused for a write even when the owner approves it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activate(journal, ['Source'])
    const started = (yield* startWork(journal, active)).state
    const { key, project } = yield* nameTarget(journal, started, 'Source')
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
