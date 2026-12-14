import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, DirectionVersion, TaskKey, acceptedVersion, promptCriteriaIn, taskPromptCriteria,
  type LiveSession, type Of, type Project, type Refusal,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import {
  acceptDirection, artifactQuote, promptDirection, resultInput, reviewAs, taskKey, taskLine, toWorking,
} from '../../../../src/store/task.probe.ts'
import { readTrace, registeredChecks } from './driver.ts'

// B18 residual: an acceptance while a recheck of the same task is open supersedes it in the
// same append — release, discard, one recheck against the newest guidance; a late report from
// the released review is refused. `recheckSupersede.qnt` is the model; this file replays its
// witnesses through the real fold.
const revised = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((item) => ({ ...item, brief: text })),
  })),
})
const v2 = revised('Use clearer wording.')
const v3 = revised('Use the clearest wording.')
const factsFor = (project: Project, key: Of<typeof TaskKey>) => ({
  outcomes: taskPromptCriteria(project, project.tasks.get(key)!).map((criterion) => criterion._tag === 'Rule'
    ? { _tag: 'Holds' as const, criterion, evidence: artifactQuote }
    : { _tag: 'Holds' as const, criterion, evidence: artifactQuote }),
  findings: [],
})
const changedFacts = (project: Project, key: Of<typeof TaskKey>) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return {
    outcomes: promptCriteriaIn(taskPromptCriteria(project, project.tasks.get(key)!), phase.basis.changed)
      .map((criterion) => criterion._tag === 'Rule'
        ? { _tag: 'Holds' as const, criterion, evidence: artifactQuote }
        : { _tag: 'Holds' as const, criterion, evidence: artifactQuote }),
    findings: [],
  }
}
const assigned = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession = session): Effect.Effect<Project, Refusal> =>
  Effect.map(startChild(journal, project, key, live, 'Review'), (committed) => committed.state)
const reviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, facts: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, { ...taskLine, key, read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, { line: 'Task', key }, live)) }),
  )
}
const latestAccepted = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  let latest = 0
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Direction') continue
    if (version.acceptedIn > latest) {
      latest = version.acceptedIn
      found = { number: version.number, value: version.value }
    }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}
const accept = (journal: Journal, project: Project, value: Direction) =>
  acceptDirection(journal, project, value, latestAccepted(project))
const firstDone = (journal: Journal) => Effect.gen(function* () {
  const working = yield* toWorking(journal, promptDirection)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const child = yield* assigned(journal, ready.state, taskKey)
  const done = yield* reviewed(journal, child, taskKey, factsFor(child, taskKey))
  expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
  return done.state
})
const openRecheck = (journal: Journal) => Effect.gen(function* () {
  const done = yield* firstDone(journal)
  const accepted = yield* accept(journal, done, v2)
  expect(accepted.tasks.get(taskKey)?.phase).toMatchObject({
    _tag: 'Reviewing', assignment: { _tag: 'Waiting' }, basis: { _tag: 'Recheck', direction: { value: v2 } },
  })
  return accepted
})
const basisOf = (project: Project) => {
  const phase = project.tasks.get(taskKey)?.phase
  if (phase?._tag !== 'ReadyToReview' && phase?._tag !== 'Reviewing') throw new Error('Expected a review phase')
  if (phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return phase.basis
}

test('recheck supersede is registered with its witness fixtures', () => {
  const root = join(import.meta.dir, '../../../..')
  expect(registeredChecks(root)).toContain('recheckSupersede')
  const revisions = new Set(['success', 'fault', 'mutant'].map((kind) =>
    readTrace(join(import.meta.dir, 'traces', 'recheckSupersede-' + kind + '.itf.json.gz'), 'recheckSupersede',
      kind as 'success' | 'fault' | 'mutant').modelRevision))
  expect(revisions.size).toBe(1)
})

for (const kind of ['success', 'fault', 'mutant'] as const)
  test('recheck supersede witness — ' + kind, () => withJournal((path) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const trace = readTrace(join(import.meta.dir, 'traces', 'recheckSupersede-' + kind + '.itf.json.gz'),
        'recheckSupersede', kind)
      let state = yield* openRecheck(journal)
      const waiting = state.tasks.get(taskKey)?.phase
      if (waiting?._tag !== 'Reviewing' || waiting.assignment._tag !== 'Waiting')
        throw new Error('Expected the open recheck')
      const queuedIn = waiting.assignment.queuedIn
      let refused = false
      let finished = false
      for (const step of trace.states.slice(1)) {
        if (!step.action) continue
        switch (step.action) {
          case 'takeReview': {
            state = yield* assigned(journal, state, taskKey)
            break
          }
          case 'refuseStale': {
            // A stale acceptance fails validation before any stop; the journal keeps the
            // assigned review and its child. The live transport regression
            // (op-3c-acceptance) drives the actual refused HTTP acceptance.
            expect(state.tasks.get(taskKey)?.phase).toMatchObject({
              _tag: 'Reviewing', assignment: { _tag: 'Assigned', queuedIn },
            })
            break
          }
          case 'acceptV3': {
            state = yield* accept(journal, state, v3)
            // The real guard supersedes even where the mutant model keeps the old basis.
            expect(state.tasks.get(taskKey)?.phase).toMatchObject({
              _tag: 'ReadyToReview', basis: { _tag: 'Recheck' },
            })
            expect(basisOf(state).direction.value).toEqual(v3)
            break
          }
          case 'lateReport': {
            const late = yield* Effect.result(submit(journal, {
              ...taskLine, key: taskKey, read: state.read, move: 'review',
              input: { facts: { outcomes: [], findings: [] } },
            }).pipe(Effect.provideService(Authority, {
              actor: Effect.succeed({ _tag: 'Review' as const, session, queuedIn, ...taskLine }),
            })))
            expect(late).toMatchObject({ _tag: 'Failure' })
            refused = true
            break
          }
          case 'startReview': {
            const ready = yield* recordTaskCommands(journal, taskKey, state.read, [])
            state = yield* assigned(journal, ready.state, taskKey)
            break
          }
          case 'reportDone': {
            const reviewing = state.tasks.get(taskKey)?.phase
            const assignedState = reviewing?._tag === 'Reviewing' && reviewing.assignment._tag === 'Assigned'
              ? state : yield* assigned(journal, state, taskKey)
            state = (yield* reviewed(journal, assignedState, taskKey, changedFacts(assignedState, taskKey))).state
            finished = true
            break
          }
          default: throw new Error('Unexpected recheck supersede action: ' + step.action)
        }
        expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(state)
      }
      if (kind === 'success') {
        expect(finished).toBe(true)
        expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
      }
      if (kind === 'fault') {
        expect(refused).toBe(true)
        expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
      }
      if (kind === 'mutant') {
        // The model's one-guard mutant keeps the old basis; the engine refuses that state.
        expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
        expect(finished).toBe(false)
      }
    })))), 30_000)

// An acceptance stops the assigned recheck's fresh child (the app confirms the process) and
// releases it in the same append: the newest basis is dispatched and the old child's report
// cannot merge.
test('an acceptance releases the assigned recheck on the newest basis in its own append', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let state = yield* openRecheck(journal)
    state = yield* assigned(journal, state, taskKey)
    const child = state.tasks.get(taskKey)?.phase
    if (child?._tag !== 'Reviewing' || child.assignment._tag !== 'Assigned')
      throw new Error('Expected the fresh review child')
    const before = state.read
    state = yield* accept(journal, state, v3)
    expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    expect(basisOf(state).changed.map((criterion) => criterion._tag === 'Contract' ? criterion.text : criterion.brief).join()).toContain('Use the clearest wording.')
    // The release and the one new recheck land with the acceptance, never after a separate stop.
    expect((yield* journal.eventsAfter(before)).slice(-3).map((event) => [event.line, event.move])).toEqual([
      ['Proposal', 'accept'], ['Task', 'release'], ['Task', 'recheck'],
    ])
    // The released child's late report is refused, never merged into the new basis.
    const late = yield* Effect.result(submit(journal, {
      ...taskLine, key: taskKey, read: state.read, move: 'review',
      input: { facts: { outcomes: [], findings: [] } },
    }).pipe(Effect.provideService(Authority, {
      actor: Effect.succeed({ _tag: 'Review' as const, session, queuedIn: child.assignment.queuedIn, ...taskLine }),
    })))
    expect(late).toMatchObject({ _tag: 'Failure' })
    const ready = yield* recordTaskCommands(journal, taskKey, state.read, [])
    state = yield* assigned(journal, ready.state, taskKey)
    state = (yield* reviewed(journal, state, taskKey, changedFacts(state, taskKey))).state
    expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))), 30_000)
