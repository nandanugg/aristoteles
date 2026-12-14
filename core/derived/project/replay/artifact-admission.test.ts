// The owner approves artifacts at activation; a later direction version adds or removes
// artifacts through its B18 difference. An added artifact joins the approved set without
// replacing it, and work using a removed artifact is rechecked. The post-activation
// `Project.next` artifact approval is gone.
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
  ApprovedFiles, ContextValue, Direction, DirectionVersion, Name, ReadPosition, Artifact, TaskKey,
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

const archive = Schema.decodeUnknownSync(Artifact)({
  name: 'Archive', brief: 'The archive write', access: 'Write', count: 'One',
})
const artifactById: Readonly<Record<number, string>> = { 10: 'Source', 11: 'Report', 12: 'Archive', 14: 'Ledger' }
const openAndFinish = (journal: Journal, project: Project, id: number) => Effect.gen(function* () {
  const named = artifactById[id]!
  const key = TaskKey.make('task:artifact-' + id)
  const { key: _key, ...base } = draftFor(project)
  const draft = { ...base, artifact: { _tag: 'Named' as const, name: Name.make(named), instance: ContextValue.make('shared') } }
  yield* sendTask(journal, key, project.read, draft).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
  const begun = (yield* staffInput(journal, {
    read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
  })).state
  const reported = (yield* reportArtifact(journal, begun, key, named)).state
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
      _tag: 'Holds' as const, criterion, evidence: citingQuote(named),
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

for (const kind of kinds) test('artifact admission replays ' + kind + ' witness against the engine', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    expect(registeredChecks(resolve(import.meta.dir, '../../../..'))).toContain('artifactAdmission')
    const trace = readTrace(
      join(import.meta.dir, 'traces', 'artifactAdmission-' + kind + '.itf.json.gz'), 'artifactAdmission', kind,
    )
    expect(trace.states.length).toBeGreaterThan(1)
    const journal = yield* open(path)
    let project: Project | undefined
    let currentArtifacts: readonly (typeof declared.artifacts)[number][] = [...declared.artifacts, archive]
    for (const [index, step] of trace.states.slice(1).entries()) {
      const prev = trace.states[index]!.state as WitnessState
      const next = step.state as WitnessState
      if (JSON.stringify(prev) === JSON.stringify(next)) continue
      switch (step.action) {
        case 'approve': {
          const opened = yield* create(journal)
          const active = yield* activateTasks(journal, opened.state, directed(currentArtifacts),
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
          currentArtifacts = [...currentArtifacts, ledger]
          project = yield* acceptDirection(journal, project, directed(currentArtifacts), latestAccepted(project))
          if (project.phase._tag !== 'Started') throw new Error('Expected Started')
          // Engine ALWAYS keeps earlier approved artifacts alongside Ledger (mutant may drop them).
          expect(project.phase.artifacts).toContain(Name.make('Report'))
          expect(project.phase.artifacts).toContain(Name.make('Ledger'))
          expectConsistent(project)
          break
        }
        case 'acceptRemove': {
          if (!project) break
          const had12 = project.tasks.get(TaskKey.make('task:artifact-12'))?.phase._tag === 'Done'
          currentArtifacts = currentArtifacts.filter(({ name }) => name !== 'Archive')
          project = yield* acceptDirection(journal, project, directed(currentArtifacts), latestAccepted(project))
          // Engine ALWAYS reopens Done work using the removed artifact (mutant may skip it).
          if (had12) expect(project.tasks.get(TaskKey.make('task:artifact-12'))?.phase._tag).toBe('Reviewing')
          expectConsistent(project)
          break
        }
        case 'settleHolds': {
          if (!project) break
          const key = TaskKey.make('task:artifact-12')
          if (project.tasks.get(key)?.phase._tag === 'Reviewing') {
            project = yield* settleRecheckVerdict(journal, project, key, 'Holds')
            expect(project.tasks.get(key)?.phase._tag).toBe('Done')
          }
          expectConsistent(project)
          break
        }
        case 'settleBreaks': {
          if (!project) break
          const key = TaskKey.make('task:artifact-12')
          if (project.tasks.get(key)?.phase._tag === 'Reviewing') {
            project = yield* settleRecheckVerdict(journal, project, key, 'Breaks')
            expect(project.tasks.get(key)?.phase._tag).toBe('Working')
          }
          expectConsistent(project)
          break
        }
        case 'tryRead': {
          if (!project) break
          const { key, project: working } = yield* nameArtifact(journal, project, 'Source')
          const refused = yield* Effect.result(reportArtifact(journal, working, key, 'Source'))
          if (refused._tag !== 'Failure') throw new Error('Write to Read artifact must be refused')
          expect(refused.failure.code).toBe('InvalidInput')
          project = yield* readOpenProject(journal)
          expectConsistent(project)
          break
        }
        default:
          throw new Error('Unhandled artifactAdmission witness action: ' + step.action)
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
  artifacts: [
    { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
    { name: 'Report', brief: 'The published report', access: 'Write', count: 'One' },
  ],
})
const ledger = Schema.decodeUnknownSync(Artifact)({
  name: 'Ledger', brief: 'The ledger write', access: 'Write', count: 'One',
})
// Later direction versions declare the same guidance with a different artifact set; no
// command rules keeps the review of the artifact tasks to its direction criterion.
const directed = (artifacts: readonly (typeof declared.artifacts)[number][]): Direction =>
  Schema.decodeUnknownSync(Direction)({ ...Schema.encodeSync(Direction)(declared), standards: [], artifacts })

const approvedFiles = Schema.decodeUnknownSync(ApprovedFiles)([
  { path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' },
])

type DirectionVersionValue = Of<typeof DirectionVersion>

const latestAccepted = (project: Project): DirectionVersionValue => {
  let found: DirectionVersionValue | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  if (!found) throw new Error('Missing an accepted direction')
  return found
}

const activate = (journal: Journal, artifacts: readonly string[]) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return (yield* activateTasks(journal, opened.state, declared, artifacts.map((name) => Name.make(name))))
})
const activated = (journal: Journal) => activate(journal, ['Source', 'Report'])

// Open one more task naming a declared artifact, and begin it.
const nameArtifact = (journal: Journal, project: Project, named: string) => Effect.gen(function* () {
  const key = TaskKey.make('task:artifact')
  const { key: _key, ...base } = draftFor(project)
  const draft = { ...base, artifact: { _tag: 'Named' as const, name: Name.make(named), instance: ContextValue.make('shared') } }
  const fresh = yield* readOpenProject(journal)
  yield* sendTask(journal, key, fresh.read, draft).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session } as const) }))
  const started = yield* staffInput(journal, {
    read: (yield* readOpenProject(journal)).read, line: 'Task', key, move: 'next', input: {},
  })
  return { key, project: started.state }
})
const citingQuote = (named: string) => ({
  ...artifactQuote, source: { _tag: 'Artifact' as const, name: Name.make(named) },
})
const reportArtifact = (journal: Journal, project: Project, key: Of<typeof TaskKey>, named: string) => {
  const report = { ...resultInput(project.read, 7, 1, 'Partly'), key }
  return staffInput(journal, { ...report, input: { ...(report.input as object),
    found: { _tag: 'Partly', evidence: [citingQuote(named)] },
    files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
  } } as never)
}
// Carry a ReadyToReview task through its review to Done, citing its artifact in the outcome.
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
      _tag: 'Holds' as const, criterion, evidence: citingQuote('Report'),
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

test('Project.next is refused after activation, and a direction acceptance adds an artifact without replacing the set', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activated(journal)
    const next = { files: approvedFiles, artifacts: [Name.make('Source')] }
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
    // v2 adds Ledger: its acceptance applies the artifact through the same diff check.
    const v2 = directed([...declared.artifacts, ledger])
    const accepted = yield* acceptDirection(journal, started, v2, latestAccepted(started))
    const phase = accepted.phase
    if (phase._tag !== 'Active' && phase._tag !== 'Started') throw new Error('The project stays open')
    expect(phase.artifacts).toContain(Name.make('Source'))
    expect(phase.artifacts).toContain(Name.make('Report'))
    expect(phase.artifacts).toContain(Name.make('Ledger'))
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    expect(events.some((event) => event.line === 'Project' && event.move === 'apply' && 'proposal' in event.input &&
      accepted.proposals.get(event.input.proposal!)?.subject.value._tag === 'Direction')).toBe(true)
    // A write naming the newly approved artifact is admitted.
    const { key, project } = yield* nameArtifact(journal, accepted, 'Ledger')
    const reported = yield* reportArtifact(journal, project, key, 'Ledger')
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

test('a direction acceptance removing an artifact rechecks Done work using it and settles to Holds or Breaks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    // Verdict 1: Holds settles the removed-artifact recheck to Done under v3.
    const journal = yield* open(path)
    const started = (yield* startWork(journal, (yield* activated(journal)))).state
    const v2 = directed([...declared.artifacts, ledger])
    const afterAdd = yield* acceptDirection(journal, started, v2, latestAccepted(started))
    const { key, project } = yield* nameArtifact(journal, afterAdd, 'Report')
    const ready = yield* reportArtifact(journal, project, key, 'Report')
    expect(ready.state.tasks.get(key)!.phase._tag).toBe('ReadyToReview')
    const done = yield* finishTask(journal, ready.state, key)
    // v3 removes Report: Done work naming it is reopened, and its stale artifact evidence dropped.
    const v3 = directed([...declared.artifacts, ledger].filter(({ name }) => name !== 'Report'))
    const accepted = yield* acceptDirection(journal, done, v3, latestAccepted(done))
    const phase = accepted.phase
    if (phase._tag !== 'Active' && phase._tag !== 'Started') throw new Error('The project stays open')
    expect(phase.artifacts).toContain(Name.make('Source'))
    expect(phase.artifacts).toContain(Name.make('Ledger'))
    const rechecked = accepted.tasks.get(key)?.phase
    if (rechecked?._tag !== 'ReadyToReview' && rechecked?._tag !== 'Reviewing')
      throw new Error('The Done task must return to recheck')
    expect(rechecked.basis._tag).toBe('Recheck')
    expect(accepted.tasks.get(key)!.direction.value.artifacts.some(({ name }) => name === 'Report')).toBe(false)
    if (rechecked.basis._tag === 'Recheck') expect(rechecked.basis.changed.length).toBeGreaterThan(0)
    const held = yield* settleRecheckVerdict(journal, accepted, key, 'Holds')
    expect(held.tasks.get(key)?.phase._tag).toBe('Done')
  })))))

test('a removed-artifact recheck settles to Breaks, rework raises WrongTask, and the owner drops it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const started = (yield* startWork(journal, (yield* activated(journal)))).state
    const v2 = directed([...declared.artifacts, ledger])
    const afterAdd = yield* acceptDirection(journal, started, v2, latestAccepted(started))
    const { key, project } = yield* nameArtifact(journal, afterAdd, 'Report')
    const ready = yield* reportArtifact(journal, project, key, 'Report')
    const done = yield* finishTask(journal, ready.state, key)
    const v3 = directed([...declared.artifacts, ledger].filter(({ name }) => name !== 'Report'))
    const accepted = yield* acceptDirection(journal, done, v3, latestAccepted(done))
    const broken = yield* settleRecheckVerdict(journal, accepted, key, 'Breaks')
    const brokenPhase = broken.tasks.get(key)?.phase
    expect(brokenPhase?._tag).toBe('Working')
    if (brokenPhase?._tag !== 'Working') throw new Error('Expected Working after Breaks')
    expect(brokenPhase.attempt.feedback._tag).toBe('Review')
    // E5: the rework cannot write to the removed artifact (artifacts.ts refuses it); the worker
    // raises WrongTask through the existing raise/fix flow, and the owner settles by dropping.
    const refusedWrite = yield* Effect.result(staffInput(journal, {
      read: broken.read, line: 'Task', key, move: 'next',
      input: {
        attempt: Number(brokenPhase.attempt.number), answer: 'Cannot write removed artifact.',
        files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      },
    }))
    if (refusedWrite._tag !== 'Failure') throw new Error('Write without declared artifact must be refused')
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
      input: { why: 'Artifact Report was removed in v3.', found: { _tag: 'NotStarted', evidence: [artifactQuote] } },
    })).state
    expect(dropped.tasks.get(key)?.phase._tag).toBe('Dropped')
  })))))

test('a Read artifact is refused for a write even when the owner approves it', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const active = yield* activate(journal, ['Source'])
    const started = (yield* startWork(journal, active)).state
    const { key, project } = yield* nameArtifact(journal, started, 'Source')
    // A write result names its Read artifact and cites it: the write itself is refused.
    const report = { ...resultInput(project.read, 7, 1), key }
    const refused = yield* Effect.result(staffInput(journal, { ...report, input: {
      ...(report.input as object),
      found: { _tag: 'Partly', evidence: [{ ...artifactQuote,
        source: { _tag: 'Artifact', name: Name.make('Source') } }] },
      files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } } as never))
    if (refused._tag !== 'Failure') throw new Error('The write to a Read artifact must be refused')
    expect(refused.failure.code).toBe('InvalidInput')
    expect(String(refused.failure.why)).toContain('Read')
  })))))
