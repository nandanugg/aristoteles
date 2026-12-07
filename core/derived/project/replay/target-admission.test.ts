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
import { expectConsistent } from './derivation.probe.ts'
import type { Journal } from '../../../services/project.ts'

const kinds = ['success', 'fault', 'mutant'] as const
type WitnessState = {
  readonly approved: readonly number[]
  readonly retired: readonly number[]
  readonly reopened: readonly number[]
  readonly heldAfterRemove: readonly number[]
  readonly returnedAfterRemove: readonly number[]
  readonly refused: readonly number[]
  readonly cited: readonly number[]
  readonly writes: readonly number[]
}

const archive = Schema.decodeUnknownSync(Target)({
  name: 'Archive', summary: 'The archive write', access: 'Write', count: 'One',
})
const targetById: Readonly<Record<number, string>> = { 10: 'Source', 11: 'Report', 12: 'Archive', 14: 'Ledger' }
const openAndFinish = (journal: Journal, project: Project, id: number) => Effect.gen(function* () {
  const named = targetById[id]!
  const key = TaskKey.make('task:target-' + id)
  const { key: _key, ...base } = draftFor(project)
  const draft = { ...base, facts: [{ name: Name.make(named), value: ContextValue.make('shared') }] }
  yield* sendTask(journal, key, project.read, draft).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
  const begun = (yield* staffInput(journal, {
    read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
  })).state
  const reported = (yield* reportTarget(journal, begun, key, named)).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const live = [...ready.sessions.values()].find((held) => held._tag === 'Live')
  if (live?._tag !== 'Live') throw new Error('Missing live review session')
  const assigned = (yield* startChild(journal, ready, key, live, 'Review')).state
  const task = assigned.tasks.get(key)!
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected an assigned review')
  const facts = {
    outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
      _tag: 'Holds' as const, criterion, evidence: targetQuote(named),
    })),
    findings: [],
  }
  const reviewed = (yield* submit(journal, { read: assigned.read, line: 'Task', key, move: 'review',
    input: { facts } }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Review', line: 'Task', key, session: live,
      queuedIn: phase.assignment.queuedIn } as const),
  }))).state
  expect(reviewed.tasks.get(key)?.phase._tag).toBe('Done')
  return reviewed
})

for (const kind of kinds) test('target admission replays ' + kind + ' witness against the engine', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    expect(registeredChecks(resolve(import.meta.dir, '../../../..'))).toContain('targetAdmission')
    const trace = readTrace(
      join(import.meta.dir, 'traces', 'targetAdmission-' + kind + '.itf.json.gz'), 'targetAdmission', kind,
    )
    expect(trace.states.length).toBeGreaterThan(1)
    const journal = yield* open(path)
    let project: Project | undefined
    let currentTargets: readonly (typeof declared.targets)[number][] = [...declared.targets, archive]
    for (const [index, step] of trace.states.slice(1).entries()) {
      const prev = trace.states[index]!.state as WitnessState
      const next = step.state as WitnessState
      if (JSON.stringify(prev) === JSON.stringify(next)) continue
      switch (step.action) {
        case 'approve': {
          const opened = yield* create(journal)
          const active = yield* activateTasks(journal, opened.state, directed(currentTargets),
            [Name.make('Source'), Name.make('Report'), Name.make('Archive')])
          project = (yield* startWork(journal, active)).state
          expectConsistent(project)
          break
        }
        case 'use11':
        case 'use12':
        case 'use14': {
          if (!project) break
          const id = Number(step.action.slice(3))
          project = yield* openAndFinish(journal, project, id)
          expectConsistent(project)
          break
        }
        case 'acceptAdd': {
          if (!project) break
          currentTargets = [...currentTargets, ledger]
          project = yield* acceptDirection(journal, project, directed(currentTargets), latestAccepted(project))
          if (project.phase._tag !== 'Started') throw new Error('Expected Started')
          // Engine ALWAYS keeps earlier approved targets alongside Ledger (mutant may drop them).
          expect(project.phase.targets).toContain(Name.make('Report'))
          expect(project.phase.targets).toContain(Name.make('Ledger'))
          expectConsistent(project)
          break
        }
        case 'acceptRemove': {
          if (!project) break
          const had12 = project.tasks.get(TaskKey.make('task:target-12'))?.phase._tag === 'Done'
          currentTargets = currentTargets.filter(({ name }) => name !== 'Archive')
          project = yield* acceptDirection(journal, project, directed(currentTargets), latestAccepted(project))
          // Engine ALWAYS reopens Done work using the removed target (mutant may skip it).
          if (had12) expect(project.tasks.get(TaskKey.make('task:target-12'))?.phase._tag).toBe('Reviewing')
          expectConsistent(project)
          break
        }
        case 'settleHolds': {
          if (!project) break
          const key = TaskKey.make('task:target-12')
          if (project.tasks.get(key)?.phase._tag === 'Reviewing') {
            project = yield* settleRecheckVerdict(journal, project, key, 'Holds')
            expect(project.tasks.get(key)?.phase._tag).toBe('Done')
          }
          expectConsistent(project)
          break
        }
        case 'settleBreaks': {
          if (!project) break
          const key = TaskKey.make('task:target-12')
          if (project.tasks.get(key)?.phase._tag === 'Reviewing') {
            project = yield* settleRecheckVerdict(journal, project, key, 'Breaks')
            expect(project.tasks.get(key)?.phase._tag).toBe('Working')
          }
          expectConsistent(project)
          break
        }
        case 'tryRead': {
          if (!project) break
          const { key, project: working } = yield* nameTarget(journal, project, 'Source')
          const refused = yield* Effect.result(reportTarget(journal, working, key, 'Source'))
          if (refused._tag !== 'Failure') throw new Error('Write to Read target must be refused')
          expect(refused.failure.code).toBe('InvalidInput')
          project = yield* readOpenProject(journal)
          expectConsistent(project)
          break
        }
        default:
          throw new Error('Unhandled targetAdmission witness action: ' + step.action)
      }
    }
    const last = trace.states.at(-1)!.state as WitnessState
    if (kind === 'success') {
      expect(last.approved).toContain(11)
      expect(last.approved).toContain(14)
      expect(last.writes).toContain(11)
    }
    if (kind === 'fault') {
      expect(last.refused).toContain(10)
      expect(last.heldAfterRemove.includes(12) || last.returnedAfterRemove.includes(12)).toBe(true)
    }
    if (kind === 'mutant')
      expect([...last.writes, ...last.cited].some((name) => !last.approved.includes(name) ||
        (last.retired.includes(name) && !last.heldAfterRemove.includes(name)) ||
        last.reopened.includes(name))).toBe(true)
  })))))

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

const settleRecheckVerdict = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks',
) => Effect.gen(function* () {
  const live = [...project.sessions.values()].find((held) => held._tag === 'Live')
  if (live?._tag !== 'Live') throw new Error('Missing live review session')
  const assigned = (yield* startChild(journal, project, key, live, 'Review')).state
  const task = assigned.tasks.get(key)!
  const phase = task.phase
  if (phase._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected an assigned recheck review')
  const facts = {
    outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
      _tag: verdict, criterion, evidence: artifactQuote,
    })),
    findings: [],
  }
  return (yield* submit(journal, { read: assigned.read, line: 'Task', key, move: 'review',
    input: { facts } }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Review', line: 'Task', key, session: live,
      queuedIn: phase.assignment.queuedIn } as const),
  }))).state
})

test('a direction acceptance removing a target rechecks Done work using it and settles to Holds or Breaks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    // Verdict 1: Holds settles the removed-target recheck to Done under v3.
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
    if (rechecked.basis._tag === 'Recheck') expect(rechecked.basis.changed.length).toBeGreaterThan(0)
    const held = yield* settleRecheckVerdict(journal, accepted, key, 'Holds')
    expect(held.tasks.get(key)?.phase._tag).toBe('Done')
  })))))

test('a removed-target recheck settles to Breaks, rework raises WrongTask, and the owner drops it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const started = (yield* startWork(journal, (yield* activated(journal)))).state
    const v2 = directed([...declared.targets, ledger])
    const afterAdd = yield* acceptDirection(journal, started, v2, latestAccepted(started))
    const { key, project } = yield* nameTarget(journal, afterAdd, 'Report')
    const ready = yield* reportTarget(journal, project, key, 'Report')
    const done = yield* finishTask(journal, ready.state, key)
    const v3 = directed([...declared.targets, ledger].filter(({ name }) => name !== 'Report'))
    const accepted = yield* acceptDirection(journal, done, v3, latestAccepted(done))
    const broken = yield* settleRecheckVerdict(journal, accepted, key, 'Breaks')
    const brokenPhase = broken.tasks.get(key)?.phase
    expect(brokenPhase?._tag).toBe('Working')
    if (brokenPhase?._tag !== 'Working') throw new Error('Expected Working after Breaks')
    expect(brokenPhase.attempt.feedback._tag).toBe('Review')
    // E5: the rework cannot write to the removed target (targets.ts refuses it); the worker
    // raises WrongTask through the existing raise/fix flow, and the owner settles by dropping.
    const refusedWrite = yield* Effect.result(staffInput(journal, {
      read: broken.read, line: 'Task', key, move: 'next',
      input: {
        attempt: Number(brokenPhase.attempt.number), summary: 'Cannot write removed target.',
        files: [{ path: 'artifact', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      },
    }))
    if (refusedWrite._tag !== 'Failure') throw new Error('Write without declared target must be refused')
    expect(refusedWrite.failure.code).toBe('InvalidInput')
    const raised = (yield* staffInput(journal, {
      read: broken.read, line: 'Task', key, move: 'raise',
      input: {
        attempt: Number(brokenPhase.attempt.number), reason: 'WrongTask',
        evidence: [artifactQuote], found: { _tag: 'None' },
      },
    })).state
    expect(raised.tasks.get(key)?.phase._tag).toBe('Raised')
    const dropped = (yield* ownerInput(journal, {
      read: raised.read, line: 'Task', key, move: 'drop',
      input: { why: 'Target Report was removed in v3.', found: { _tag: 'NotStarted', evidence: [artifactQuote] } },
    })).state
    expect(dropped.tasks.get(key)?.phase._tag).toBe('Dropped')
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
