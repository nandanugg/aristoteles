import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, TaskKey, promptCriteriaIn, taskPromptCriteria,
  type LiveSession, type Of, type Project, type Refusal, type Task,
} from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold, readPosition } from '../../../state/project.ts'
import { open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import {
  acceptDirection, artifactQuote, promptDirection, resultInput, reviewAs, taskKey, taskLine, toWorking,
} from '../../../../src/store/task.probe.ts'
import { readTrace, registeredChecks } from './driver.ts'
import { recheckUnaffected } from '../guidance-changes.ts'

const revised = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((item) => ({ ...item, brief: text })),
  })),
})
const v2 = revised('Use clearer wording.')
const v3 = revised('Use the clearest wording.')
const unrelated = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  summary: { lead: 'A different summary only.', points: ['The summary differs but the brief does not.'] },
})

const reviewFacts = (
  criteria: readonly ReturnType<typeof taskPromptCriteria>[number][],
  verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => ({
  outcomes: criteria.map((criterion) => ({ _tag: verdict, criterion, evidence })),
  notes: [],
})
const currentFacts = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => reviewFacts(taskPromptCriteria(project, project.tasks.get(key)!), verdict, evidence)
const changedFacts = (
  project: Project, key: Of<typeof TaskKey>, verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck basis')
  return reviewFacts(promptCriteriaIn(taskPromptCriteria(project, project.tasks.get(key)!), phase.basis.changed), verdict, evidence)
}
const assigned = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession = session): Effect.Effect<Project, Refusal> =>
  Effect.map(startChild(journal, project, key, live, 'Review'), (committed) => committed.state)
const reviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, findings: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, { ...taskLine, key, read: project.read, move: 'review', input: { findings } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, { line: 'Task', key }, live)) }),
  )
}

const firstDone = (journal: Journal) => Effect.gen(function* () {
  const working = yield* toWorking(journal, promptDirection)
  const reported = yield* staffInput(journal, resultInput(working.state.read))
  const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
  const child = yield* assigned(journal, ready.state, taskKey)
  const done = yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey))
  expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
  return done
})
const recheckBasis = (project: Project) => {
  const phase = project.tasks.get(taskKey)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck review')
  return phase.basis
}
const recheckTask = (project: Project) => {
  const task = project.tasks.get(taskKey)
  if (!task) throw new Error('Missing recheck task')
  return task
}
const doneOutcomes = (project: Project) => {
  const phase = project.tasks.get(taskKey)?.phase
  if (phase?._tag !== 'Done') throw new Error('Expected Done')
  return phase.outcomes
}

// ---- Witness fixtures -------------------------------------------------------

const checks = ['guidanceChanges', 'guidanceReopen', 'guidanceOutcomes'] as const
const kinds = ['success', 'fault', 'mutant'] as const
const tagOf = (value: unknown): string =>
  typeof value === 'string' ? value : String((value as { tag: unknown }).tag)
const traceOf = (check: string, kind: (typeof kinds)[number]) =>
  readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)

test('guidance checks are registered with their witness fixtures', () => {
  const root = join(import.meta.dir, '../../../..')
  for (const check of checks) {
    expect(registeredChecks(root)).toContain(check)
    expect(new Set(kinds.map((kind) => traceOf(check, kind).modelRevision)).size).toBe(1)
  }
})

const dispatchedList = (modeled: Readonly<Record<string, unknown>>, phase: Task['phase'] | undefined, kind: string) => {
  if (phase?._tag !== 'ReadyToReview' && phase?._tag !== 'Reviewing') return
  if (phase.basis._tag !== 'Recheck') return
  const basis = modeled.basis as { readonly value?: { readonly toCheck?: readonly unknown[] } } | undefined
  // The engine’s dispatched to-check list is exactly the model’s changed/new list. The
  // mutant trace records the wrong model list; the real engine still dispatches the right one.
  if (kind !== 'mutant')
    expect(phase.basis.changed).toHaveLength(basis?.value?.toCheck?.length ?? -1)
  // An unchanged criterion is never checked again.
  expect(phase.basis.changed.some((criterion) => criterion._tag !== 'Contract' && criterion.brief === promptDirection.standards[0]!.brief)).toBe(false)
}

for (const kind of kinds) test('guidance changes witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf('guidanceChanges', kind)
    const done = yield* firstDone(journal)
    let state = yield* acceptDirection(journal, done.state, v2, done.state.tasks.get(taskKey)!.direction)
    const live: LiveSession = session
    let staleRefused = false
    let finished = false
    let child: { readonly session: LiveSession; readonly queuedIn: Of<typeof EventNumber> } | undefined
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      const modeled = step.state
      switch (step.action) {
        case 'startReview': {
          state = yield* assigned(journal, state, taskKey, live)
          const phase = state.tasks.get(taskKey)?.phase
          if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
            throw new Error('Expected the fresh review child')
          child = { session: live, queuedIn: phase.assignment.queuedIn }
          dispatchedList(modeled, phase, kind)
          break
        }
        case 'report': {
          state = (yield* reviewed(journal, state, taskKey, changedFacts(state, taskKey))).state
          expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
          finished = true
          break
        }
        case 'supersede': {
          const version = versionOf(tagOf(modeled.accepted))
          state = yield* acceptDirection(journal, state, version, state.tasks.get(taskKey)!.direction)
          // The acceptance stops the assigned child and releases the review in the same
          // flow: the newest basis is dispatched, never left in review on the old list.
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({
            _tag: 'ReadyToReview', basis: { _tag: 'Recheck', direction: { value: v3 } },
          })
          break
        }
        case 'reportOld': {
          if (!child) throw new Error('Expected the replaced child')
          const refused = yield* Effect.result(submit(journal, {
            ...taskLine, key: taskKey, read: state.read, move: 'review',
            input: { findings: { outcomes: [], notes: [] } },
          }).pipe(Effect.provideService(Authority, {
            actor: Effect.succeed({ _tag: 'Review' as const, session: child.session, queuedIn: child.queuedIn, ...taskLine }),
          })))
          expect(refused).toMatchObject({ _tag: 'Failure' })
          staleRefused = true
          break
        }
        case 'replace': {
          // The acceptance already disposed the old child and dispatched the newest basis;
          // the model's separate replacement step has nothing left to change.
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({
            _tag: 'ReadyToReview', basis: { _tag: 'Recheck', direction: { value: v3 } },
          })
          dispatchedList(modeled, state.tasks.get(taskKey)?.phase, kind)
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
    }
    if (kind === 'success') {
      expect(finished).toBe(true)
      expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
      expect(doneOutcomes(state).filter((outcome) => outcome._tag === 'Holds')).toHaveLength(2)
    }
    if (kind === 'fault' || kind === 'mutant') {
      // The real guard refuses the delayed report; the mutant model would have closed Done.
      expect(staleRefused).toBe(true)
      expect(finished).toBe(false)
    }
    // The superseding acceptance refuses the old report and replaces the basis in its own
    // flow; both the fault and the list mutant end on the newest dispatched list.
    if (kind === 'fault' || kind === 'mutant') {
      expect(state.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'ReadyToReview', basis: { _tag: 'Recheck', direction: { value: v3 } },
      })
      dispatchedList(trace.states.at(-1)!.state, state.tasks.get(taskKey)?.phase, kind)
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))), 30_000)

for (const kind of kinds) test('guidance reopen witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf('guidanceReopen', kind)
    const done = yield* firstDone(journal)
    let state = done.state
    let finished = false
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      switch (step.action) {
        case 'accept': {
          const version = versionOf(tagOf(step.state.accepted))
          state = yield* acceptDirection(journal, state, version, done.state.tasks.get(taskKey)!.direction)
          if (version === v2)
            expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
          else expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
          break
        }
        case 'startReview': {
          state = yield* assigned(journal, state, taskKey)
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
          break
        }
        case 'report': {
          state = (yield* reviewed(journal, state, taskKey, changedFacts(state, taskKey))).state
          finished = true
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
    }
    if (kind === 'success') {
      expect(finished).toBe(true)
      expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
      expect(doneOutcomes(state).filter((outcome) => outcome._tag === 'Holds')).toHaveLength(2)
    }
    if (kind === 'fault') {
      // An unrelated acceptance leaves the Done result exactly as it was.
      expect(finished).toBe(false)
      expect(doneOutcomes(state)).toEqual(doneOutcomes(done.state))
      expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    }
    if (kind === 'mutant') {
      // The mutant model reopens; the real guard keeps the task Done.
      expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))), 30_000)

for (const kind of kinds) test('guidance outcomes witness — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = traceOf('guidanceOutcomes', kind)
    const done = yield* firstDone(journal)
    let state = done.state
    let finished = false
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      switch (step.action) {
        case 'accept': {
          state = yield* acceptDirection(journal, state, v2, done.state.tasks.get(taskKey)!.direction)
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
          break
        }
        case 'startReview': {
          state = yield* assigned(journal, state, taskKey)
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
          break
        }
        case 'report': {
          state = (yield* reviewed(journal, state, taskKey, changedFacts(state, taskKey))).state
          finished = true
          break
        }
        default: throw new Error('Unexpected witness action: ' + step.action)
      }
    }
    if (kind === 'success') {
      expect(finished).toBe(true)
      expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
      expect(doneOutcomes(state).filter((outcome) => outcome._tag === 'Holds')).toHaveLength(2)
    }
    if (kind === 'fault' || kind === 'mutant') {
      // The recheck keeps the unaffected outcome while the changed criterion is judged.
      const basis = recheckBasis(state)
      expect(recheckUnaffected(state, recheckTask(state), basis)).toHaveLength(1)
      expect(finished).toBe(false)
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))), 30_000)

const versionOf = (tag: string) =>
  tag === 'V2' ? v2 : tag === 'V3' ? v3 : tag === 'Unrelated' ? unrelated : promptDirection
