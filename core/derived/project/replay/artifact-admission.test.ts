// The owner approves artifacts at activation; a later direction version adds or removes
// artifacts through its B18 difference. An added artifact joins the approved set without
// replacing it, and work using a removed artifact is rechecked.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { join, resolve } from 'node:path'
import { Authority, submit } from '../../../actions/project.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../../../actions/task.ts'
import { create, open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { acceptDirection, activateTasks, artifactQuote, draftFor, resultInput } from '../../../../src/store/task.probe.ts'
import { direction } from '../../../../src/store/proposal.probe.ts'
import {
  Artifact, ContextValue, Direction, DirectionVersion, Name, TaskKey,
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
  const findings = {
    outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
      _tag: 'Holds' as const, criterion, evidence: citingQuote(named),
    })),
    notes: [],
  }
  const reviewed = (yield* submit(journal, { read: assigned.read, line: 'Task', key, move: 'review',
    input: { findings } }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Review', line: 'Task', key, session: live,
      queuedIn: phase.assignment.queuedIn } as const),
  }))).state
  expect(reviewed.tasks.get(key)?.phase._tag).toBe('Done')
  return reviewed
})

for (const kind of kinds) test('artifactAdmission witness — ' + kind, () =>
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
          project = active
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
  const findings = {
    outcomes: taskPromptCriteria(assigned, task).map((criterion) => ({
      _tag: verdict, criterion, evidence: artifactQuote,
    })),
    notes: [],
  }
  return (yield* submit(journal, { read: assigned.read, line: 'Task', key, move: 'review',
    input: { findings } }).pipe(Effect.provideService(Authority, {
    actor: Effect.succeed({ _tag: 'Review', line: 'Task', key, session: live,
      queuedIn: phase.assignment.queuedIn } as const),
  }))).state
})
