import { expect, test } from 'bun:test'
import { dirname, join } from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readProjectWithHistory, startChild } from '../../../actions/staff-session.ts'
import { taskReviewWaitText } from '../../../../adapters/cli/project.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  CommandOutcome, Direction, DirectionVersion, EventNumber, OptionIndex, Rationale, staffedIn, StaffSessionKey, TaskKey,
  promptCriteriaIn, taskCommandRules, taskPromptCriteria,
  type LiveSession, type Of, type Project, type Refusal, type Task,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { readPosition } from '../../../state/project.ts'
import { fold, historyOf } from '../../../state/project.ts'
import { create, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import {
  acceptDirection, activateTasks, artifactQuote, draftFor, promptDirection, resultInput, reviewAs, taskKey, taskLine, toWorking,
} from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { recoverTaskCommand, runTaskCommands, taskCommandBlock } from '../../../effects/project-commands.ts'
import { liveTaskCommands } from '../../../../adapters/live/task-commands.ts'
import { readTrace, registeredChecks } from './driver.ts'
import { reserveCommandCapture } from '../../../services/project.ts'

const rule = promptDirection.standards[0]!.rules[0]!
const revised = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((item) => ({ ...item, text })),
  })),
})
const v2 = revised('Use clearer wording.')
const v3 = revised('Use the clearest wording.')
const unrelated = Schema.decodeUnknownSync(Direction)({ ...promptDirection, summary: 'A different summary only.' })

const quoteFor = (file: string) => ({ _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text: '7' })
const reviewFacts = (
  criteria: readonly ReturnType<typeof taskPromptCriteria>[number][],
  verdict: 'Holds' | 'Breaks' = 'Holds', evidence: unknown = artifactQuote,
) => ({
  outcomes: criteria.map((criterion) => criterion._tag === 'Rule'
    ? { _tag: verdict, rule: criterion, evidence }
    : { _tag: verdict, criterion, evidence }),
  findings: [],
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
const reviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, facts: unknown) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Expected an assigned review')
  const live = project.sessions.get(phase.assignment.actor.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live review session')
  return submit(journal, { ...taskLine, key, read: project.read, move: 'review', input: { facts } }).pipe(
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
const latestAccepted = (project: Project): Of<typeof DirectionVersion> => {
  let found: Of<typeof DirectionVersion> | undefined
  for (const { phase } of project.proposals.values()) {
    if (phase._tag !== 'Accepted') continue
    const version = phase.version
    if (version.value._tag !== 'Direction') continue
    if (!found || version.acceptedIn > found.acceptedIn)
      found = { number: version.number, acceptedIn: version.acceptedIn, value: version.value }
  }
  return found ?? project.tasks.get(taskKey)!.direction
}
const accept = (journal: Journal, project: Project, value: Direction) =>
  acceptDirection(journal, project, value, latestAccepted(project))
const recheckBasis = (project: Project) => {
  const phase = project.tasks.get(taskKey)?.phase
  if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected a recheck review')
  return phase.basis
}
const doneOutcomes = (project: Project) => {
  const phase = project.tasks.get(taskKey)?.phase
  if (phase?._tag !== 'Done') throw new Error('Expected Done')
  return phase.outcomes
}
const workerSession = (project: Project) => {
  const live = project.sessions.get(StaffSessionKey.make('session:2'))
  if (live?._tag !== 'Live') throw new Error('Expected the replacement session')
  return live
}
const startReplacement = (journal: Journal, project: Project) =>
  Effect.map(startSession(journal, project, {
    key: StaffSessionKey.make('session:2'), staff: session.staff.key, pane: session.pane,
    staffedIn: staffedIn(project),
  }), ({ state }) => state)

const chainPart = (key: Of<typeof TaskKey>) => ({
  task: key, name: key, goal: 'Complete the part.', role: session.staff.roles[0]!,
  order: { _tag: 'Independent' }, why: 'This part fits one attempt.',
})
const chainPlan = (key: Of<typeof TaskKey>) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts: [chainPart(key)],
})
const openChain = (journal: Journal, value: Direction, partKey: Of<typeof TaskKey>) => Effect.gen(function* () {
  const created = yield* create(journal)
  const active = (yield* startWork(journal, yield* activateTasks(journal, created.state, value))).state
  const { key, ...draft } = draftFor(active)
  const state = (yield* ownerInput(journal, { line: 'Task', key, read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: chainPlan(partKey),
  } })).state
  return { root: key, state }
})
const finishPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, file: string) => Effect.gen(function* () {
  const working = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  const reported = (yield* staffInput(journal, { line: 'Task', key, read: working.read, move: 'next', input: {
    attempt: 1, summary: 'Checked result', files: [{ path: file, image: { _tag: 'Present', contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
  } })).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const child = yield* assigned(journal, ready, key)
  return yield* reviewed(journal, child, key, currentFacts(child, key, 'Holds', quoteFor(file)))
})

test('an identical or unrelated acceptance leaves Done work alone', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const pinned = done.state.tasks.get(taskKey)!.direction
    const other = yield* acceptDirection(journal, done.state, unrelated, latestAccepted(done.state))
    expect(other.tasks.get(taskKey)?.phase._tag).toBe('Done')
    const identical = yield* acceptDirection(journal, other, promptDirection, latestAccepted(other))
    expect(identical.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(identical.tasks.get(taskKey)!.direction).toEqual(pinned)
  })))), 30_000)

test('a changed rule reopens Done, carries the unaffected direction outcome and returns Done', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const before = doneOutcomes(done.state)
    const accepted = yield* accept(journal, done.state, v2)
    expect(accepted.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
    const basis = recheckBasis(accepted)
    expect(basis.direction.value).toEqual(v2)
    expect(basis.changed).toHaveLength(1)
    expect(basis.removed).toHaveLength(1)
    expect(basis.result.doneIn).toBe(done.event.number)
    expect(basis.unaffected).toHaveLength(1)
    expect(basis.unaffected[0]).toMatchObject({ _tag: 'Holds', criterion: { _tag: 'Direction' } })

    const child = yield* assigned(journal, accepted, taskKey)
    const final = yield* reviewed(journal, child, taskKey, changedFacts(child, taskKey))
    expect(final.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    expect(doneOutcomes(final.state).filter((outcome) => outcome._tag === 'Holds')).toHaveLength(2)
    const history = Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null))))
    expect(history.size).toBe(2)
    expect(history.get(done.event.number)?.outcomes).toEqual(before)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null))))).toEqual(final.state)
  })))), 30_000)

test('removing a rule drops its outcome and a repeated acceptance does not reopen again', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const noRule = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [] })),
    })
    const accepted = yield* accept(journal, done.state, noRule)
    const basis = recheckBasis(accepted)
    expect(basis.changed).toHaveLength(0)
    expect(basis.removed).toHaveLength(1)
    expect(basis.unaffected).toHaveLength(1)
    const child = yield* assigned(journal, accepted, taskKey)
    const final = yield* reviewed(journal, child, taskKey, { outcomes: [], findings: [] })
    expect(final.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Done', outcomes: [{ criterion: { _tag: 'Direction' } }],
    })
    const repeated = yield* acceptDirection(journal, final.state, noRule, final.state.tasks.get(taskKey)!.direction)
    expect(repeated.tasks.get(taskKey)?.phase._tag).toBe('Done')
  })))), 30_000)

test('an added rule becomes the only changed criterion and its outcome joins the completion', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const extra = { ...rule, name: 'Extra rule', text: 'Also mention the audience.' }
    const added = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [rule, extra] })),
    })
    const accepted = yield* acceptDirection(journal, done.state, added, latestAccepted(done.state))
    const basis = recheckBasis(accepted)
    expect(basis.changed).toHaveLength(1)
    expect(basis.changed[0]).toMatchObject({ name: 'Extra rule' })
    expect(basis.removed).toHaveLength(0)
    expect(basis.unaffected).toHaveLength(2)
    const child = yield* assigned(journal, accepted, taskKey)
    const final = (yield* reviewed(journal, child, taskKey, changedFacts(child, taskKey))).state
    expect(doneOutcomes(final)).toHaveLength(3)
  })))), 30_000)

test('duplicate equal rules keep their multiplicity through the diff and the review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const twice = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [rule, rule] })),
    })
    const working = yield* toWorking(journal, twice)
    const reported = yield* staffInput(journal, resultInput(working.state.read))
    const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
    const child = yield* assigned(journal, ready.state, taskKey)
    const done = yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey))
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')

    const thrice = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [rule, rule, rule] })),
    })
    const accepted = yield* acceptDirection(journal, done.state, thrice, done.state.tasks.get(taskKey)!.direction)
    const basis = recheckBasis(accepted)
    expect(basis.changed).toHaveLength(1)
    expect(basis.removed).toHaveLength(0)
    expect(basis.unaffected.filter((outcome) => 'rule' in outcome)).toHaveLength(2)
    const fresh = yield* assigned(journal, accepted, taskKey)
    const final = yield* reviewed(journal, fresh, taskKey, changedFacts(fresh, taskKey))
    expect(doneOutcomes(final.state).filter((outcome) => 'rule' in outcome)).toHaveLength(3)
  })))), 30_000)

test('a superseding acceptance refuses the old report, replaces the basis and completes on the newest one', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const accepted = yield* accept(journal, done.state, v2)
    const oldChild = yield* assigned(journal, accepted, taskKey)
    const oldFacts = changedFacts(oldChild, taskKey)

    const superseded = yield* acceptDirection(journal, oldChild, v3, accepted.tasks.get(taskKey)!.direction)
    // The acceptance stops the assigned fresh child and releases it in the same flow: the
    // newest basis is already dispatched, never left on the old list.
    expect(superseded.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'ReadyToReview', basis: { _tag: 'Recheck', direction: { value: v3 } },
    })
    const child = reviewAs(oldChild, taskLine)
    const stale = yield* Effect.result(submit(journal, {
      ...taskLine, key: taskKey, read: superseded.read, move: 'review', input: { facts: oldFacts },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(child) })))
    expect(stale).toMatchObject({ _tag: 'Failure' })

    const ready = yield* recordTaskCommands(journal, taskKey, superseded.read, [])
    const fresh = yield* assigned(journal, ready.state, taskKey)
    const final = yield* reviewed(journal, fresh, taskKey, changedFacts(fresh, taskKey))
    expect(final.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    const history = Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null))))
    const basis = [...history.values()].filter(({ task }) => task === taskKey).at(-1)
    expect(basis?.outcomes).toHaveLength(2)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null))))).toEqual(final.state)
  })))), 30_000)

// ---- Focused state tests ---------------------------------------------------

const commandDirection = (first: string, second: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      { ...rule, name: 'A', text: 'The first command passes.', verification: { _tag: 'Command', text: first } },
      { ...rule, name: 'B', text: 'The second command passes.', verification: { _tag: 'Command', text: second } },
    ],
  })),
})
const mixedDirection = (commandText: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: [
      standard.rules[0]!,
      { ...standard.rules[0]!, name: 'Command check', text: 'The command passes.', verification: { _tag: 'Command', text: commandText } },
    ],
  })),
})
const quoteForText = (file: string, text: string) => ({ _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text })
// One prompt rule beside the live command observation a recheck must renew.
const observedRule = {
  _tag: 'Rule' as const, name: 'Observed marker', text: 'Observe the live target.',
  verification: { _tag: 'Command' as const, text: 'cat marker' },
  knownBreaks: [],
  examples: { holds: [{ _tag: 'MadeUp' as const, text: 'Observed.' }], breaks: [{ _tag: 'MadeUp' as const, text: 'Not observed.' }] },
}
const observedDirection = (text: string): Direction => Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard, rules: [{ ...rule, text }, observedRule],
  })),
})
const recordedOutcome = (project: Project, key: Of<typeof TaskKey>) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || !phase.outcomes[0]) throw new Error('Expected a recorded command outcome')
  return phase.outcomes[0]
}

test('a recheck re-observes every command rule and drops removed outcomes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    const journal = yield* open(path)
    const initial = commandDirection("printf 'A\\n' >> call-count", "printf 'B\\n' >> call-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assigned(journal, queued, taskKey)
    const done = yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey))
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(readFileSync(join(directory, 'call-count'), 'utf8')).toBe('A\nB\n')

    const changed = commandDirection("printf 'A\\n' >> call-count", "printf 'C\\n' >> call-count")
    const accepted = yield* acceptDirection(journal, done.state, changed, latestAccepted(done.state))
    expect(accepted.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    // B15: a command observation is never reused. A and C both re-observe on the new basis.
    expect(readFileSync(join(directory, 'call-count'), 'utf8')).toBe('A\nB\nA\nC\n')
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ rule: { name: 'A' } }, { rule: { name: 'B', text: 'The second command passes.', verification: { text: "printf 'C\\n' >> call-count" } } }],
    })
    const fresh = yield* assigned(journal, reviewing, taskKey)
    const final = yield* reviewed(journal, fresh, taskKey, changedFacts(fresh, taskKey))
    expect(final.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(currentFacts(fresh, taskKey).outcomes).toHaveLength(1)
  })))), 30_000)

test('a prompt rule before a command does not shift the command’s receipt identity', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    const journal = yield* open(path)
    const initial = mixedDirection("printf 'C\\n' >> mixed-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assigned(journal, queued, taskKey)
    const done = (yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey))).state
    expect(done.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(readFileSync(join(directory, 'mixed-count'), 'utf8')).toBe('C\n')

    const changedDirectionText = Schema.decodeUnknownSync(Direction)({ ...initial, text: 'A different whole purpose.' })
    const accepted = yield* acceptDirection(journal, done, changedDirectionText, latestAccepted(done))
    expect(accepted.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck' } })
    expect(yield* taskCommandBlock(journal, taskKey, liveTaskCommands(directory))).toBeNull()
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    // The rule keeps its identity, and the recheck re-observes it once on the new basis.
    expect(readFileSync(join(directory, 'mixed-count'), 'utf8')).toBe('C\nC\n')
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ rule: { name: 'Command check', verification: { text: "printf 'C\\n' >> mixed-count" } } }],
    })
  })))), 30_000)

test('an unchanged prompt whose evidence must be re-observed is listed and required on the recheck', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    writeFileSync(join(directory, 'marker'), '3')
    const journal = yield* open(path)
    const initial = observedDirection('Use clear wording.')
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assigned(journal, queued, taskKey)
    // The prompt outcomes cite the recorded command observation, never a file.
    const observed = recordedOutcome(queued, taskKey).evidence
    const done = (yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey, 'Holds', observed))).state
    expect(done.tasks.get(taskKey)?.phase._tag).toBe('Done')

    const accepted = yield* acceptDirection(journal, done, observedDirection('Use clearer wording.'), latestAccepted(done))
    const task = accepted.tasks.get(taskKey)!
    const phase = task.phase
    if (phase._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected the recheck')
    // No receipt carries, so the review asks again for every prompt it must judge, including
    // the unchanged direction criterion whose only outcome was a command observation.
    expect(phase.basis.unaffected).toEqual([])
    expect(promptCriteriaIn(taskPromptCriteria(accepted, task), phase.basis.changed)
      .map((criterion) => String(criterion.text))).toEqual([String(task.direction.value.text), 'Use clearer wording.'])

    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const fresh = yield* assigned(journal, reviewing, taskKey)
    const freshTask = fresh.tasks.get(taskKey)!
    const freshPhase = freshTask.phase
    if (freshPhase._tag !== 'Reviewing' || freshPhase.basis._tag !== 'Recheck') throw new Error('Expected the fresh recheck')
    const { history } = yield* readProjectWithHistory(journal)
    const wait = taskReviewWaitText(reviewing, history, [reviewing.tasks.get(taskKey)!], taskKey, reviewing.read)
    // The wait lists both prompt criteria and leaves the unchanged command rule to the capture.
    const criteria = wait.slice(wait.indexOf('Criteria this review checks:'), wait.indexOf('work review'))
    expect(criteria).toContain('Use clearer wording.')
    expect(criteria).toContain(task.direction.value.text)
    expect(criteria).not.toContain('Observe the live target.')
    const promised = reviewFacts(promptCriteriaIn(taskPromptCriteria(fresh, freshTask), freshPhase.basis.changed),
      'Holds', recordedOutcome(reviewing, taskKey).evidence)
    const ruleOnly = { ...promised, outcomes: promised.outcomes.filter((outcome) => 'rule' in outcome) }
    expect(yield* Effect.result(reviewed(journal, fresh, taskKey, ruleOnly)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect((yield* reviewed(journal, fresh, taskKey, promised)).state.tasks.get(taskKey)?.phase._tag).toBe('Done')
  })))), 30_000)

test('a changed command after a prompt rule runs in a fresh slot instead of refusing', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    const journal = yield* open(path)
    const initial = mixedDirection("printf 'C\\n' >> changed-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assigned(journal, queued, taskKey)
    const done = (yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey))).state

    const changed = mixedDirection("printf 'D\\n' >> changed-count")
    const accepted = yield* acceptDirection(journal, done, changed, latestAccepted(done))
    expect(accepted.tasks.get(taskKey)?.phase._tag).toBe('ReadyToReview')
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    expect(readFileSync(join(directory, 'changed-count'), 'utf8')).toBe('C\nD\n')
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ rule: { verification: { text: "printf 'D\\n' >> changed-count" } } }],
    })
  })))), 30_000)

test('recovery finds the changed command by its rule identity after an interrupted run', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const directory = dirname(path)
    writeFileSync(join(directory, 'artifact'), '7')
    const journal = yield* open(path)
    const initial = mixedDirection("printf 'C\\n' >> recover-count")
    const working = yield* toWorking(journal, initial)
    yield* staffInput(journal, resultInput(working.state.read))
    const queued = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    const child = yield* assigned(journal, queued, taskKey)
    const done = (yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey))).state

    const changed = mixedDirection("printf 'D\\n' >> recover-count")
    const accepted = yield* acceptDirection(journal, done, changed, latestAccepted(done))
    const task = accepted.tasks.get(taskKey)!
    if (task.phase._tag !== 'ReadyToReview') throw new Error('Expected the changed command recheck')
    const reportedIn = task.phase.result.reportedIn
    const commandRule = taskCommandRules(accepted, task).find(({ verification }) => verification._tag === 'Command')
    if (!commandRule || commandRule.verification._tag !== 'Command') throw new Error('Expected the changed command rule')
    // A recheck's receipt belongs to the review moment, not the result's original report.
    const receipt = {
      directory: journal.directory, database: journal.database, reportedIn: task.changedIn,
      slot: OptionIndex.make(0), rule: commandRule,
    }
    expect(yield* reserveCommandCapture(directory, receipt)).toMatchObject({ _tag: 'Reserved' })
    expect(yield* taskCommandBlock(journal, taskKey, liveTaskCommands(directory))).toContain('unconfirmed')
    const outcome = Schema.decodeUnknownSync(CommandOutcome)({
      _tag: 'Holds', rule: commandRule,
      evidence: { _tag: 'CommandOutput', command: commandRule.verification, exit: 0, stdout: 'observed', stderr: '' },
    })
    yield* recoverTaskCommand(journal, taskKey, reportedIn, outcome, liveTaskCommands(directory))
    const reviewing = (yield* runTaskCommands(journal, taskKey, liveTaskCommands(directory))).state
    expect(reviewing.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', outcomes: [{ rule: { verification: { text: "printf 'D\\n' >> recover-count" } } }],
    })
    // Recovery reused the observed output; the changed command did not run again.
    expect(readFileSync(join(directory, 'recover-count'), 'utf8')).toBe('C\n')
  })))), 30_000)

test('a first break on a recheck uses the fresh retry basis and a live attempt resumes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    const reported = yield* staffInput(journal, resultInput(working.state.read))
    const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
    const firstChild = yield* assigned(journal, ready.state, taskKey)
    const broken = (yield* reviewed(journal, firstChild, taskKey, currentFacts(firstChild, taskKey, 'Breaks'))).state
    expect(broken.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Working' }, retryCount: 1 })
    const reworked = yield* staffInput(journal, resultInput(broken.read))
    const readyAgain = yield* recordTaskCommands(journal, taskKey, reworked.state.read, [])
    const secondChild = yield* assigned(journal, readyAgain.state, taskKey)
    const done = (yield* reviewed(journal, secondChild, taskKey, currentFacts(secondChild, taskKey))).state
    expect(done.tasks.get(taskKey)?.phase._tag).toBe('Done')

    const accepted = yield* acceptDirection(journal, done, v2, latestAccepted(done))
    const child = yield* assigned(journal, accepted, taskKey)
    const rechecked = (yield* reviewed(journal, child, taskKey, changedFacts(child, taskKey, 'Breaks'))).state
    expect(rechecked.tasks.get(taskKey)).toMatchObject({
      phase: { _tag: 'Working', attempt: { feedback: { _tag: 'Review' } } },
      retryCount: 1,
    })
  })))), 30_000)

test('a recheck break after the attempt session ended uses the fresh-attempt path', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const ended = (yield* observeSession(journal, done.state, session.key, 'Ended')).state
    const replacement = yield* startReplacement(journal, ended)
    const accepted = yield* acceptDirection(journal, replacement, v2, latestAccepted(replacement))
    const child = yield* assigned(journal, accepted, taskKey, workerSession(replacement))
    const rechecked = (yield* reviewed(journal, child, taskKey, changedFacts(child, taskKey, 'Breaks'))).state
    expect(rechecked.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Sent', feedback: { _tag: 'Review', breaks: [{ _tag: 'Breaks' }] },
    })
  })))), 30_000)

test('a parent that re-enters review attaches its own changed tier basis', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:parent-basis-piece')
    const chain = yield* openChain(journal, promptDirection, piece)
    const partDone = yield* finishPart(journal, chain.state, piece, 'piece.txt')
    const rootReviewer = yield* assigned(journal, partDone.state, chain.root)
    const rootDone = (yield* reviewed(journal, rootReviewer, chain.root, currentFacts(rootReviewer, chain.root, 'Holds', quoteFor('piece.txt')))).state
    expect(rootDone.tasks.get(chain.root)?.phase._tag).toBe('Done')

    const whole = Schema.decodeUnknownSync(Direction)({ ...promptDirection, text: 'State the whole purpose differently.' })
    const accepted = yield* acceptDirection(journal, rootDone, whole, latestAccepted(rootDone))
    expect(accepted.tasks.get(piece)?.phase._tag).toBe('Done')
    const phase = accepted.tasks.get(chain.root)?.phase
    expect(phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
    if (phase?._tag !== 'Reviewing' || phase.basis._tag !== 'Recheck') throw new Error('Expected the parent recheck')
    expect(phase.basis.changed).toHaveLength(1)
    expect(phase.basis.changed[0]).toMatchObject({ _tag: 'Direction' })
    expect(phase.basis.unaffected).toHaveLength(0)

    const parentReviewer = yield* assigned(journal, accepted, chain.root)
    const parentAgain = (yield* reviewed(journal, parentReviewer, chain.root, changedFacts(parentReviewer, chain.root, 'Holds', quoteFor('piece.txt')))).state
    expect(parentAgain.tasks.get(chain.root)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null)))).size).toBe(3)
  })))), 30_000)

test('a newly scoped standard reopens its Done part and returns the Done parent to Split', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:scoped-piece')
    const scoped = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({
        ...standard,
        scope: { _tag: 'Where', role: 'None', facts: [{ name: 'System', value: 'Missing' }] },
      })),
    })
    const broad = Schema.decodeUnknownSync(Direction)({
      ...scoped,
      standards: scoped.standards.map((standard) => ({ ...standard, scope: { _tag: 'Everywhere' } })),
    })
    const chain = yield* openChain(journal, scoped, piece)
    const partDone = yield* finishPart(journal, chain.state, piece, 'piece.txt')
    expect(partDone.state.tasks.get(piece)?.phase._tag).toBe('Done')
    const rootReviewer = yield* assigned(journal, partDone.state, chain.root)
    const rootDone = (yield* reviewed(journal, rootReviewer, chain.root, currentFacts(rootReviewer, chain.root, 'Holds', quoteFor('piece.txt')))).state
    expect(rootDone.tasks.get(chain.root)?.phase._tag).toBe('Done')

    const accepted = yield* acceptDirection(journal, rootDone, broad, latestAccepted(rootDone))
    expect(accepted.tasks.get(chain.root)?.phase._tag).toBe('Split')
    expect(accepted.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
    const basis = (accepted.tasks.get(piece)!.phase as Extract<Task['phase'], { _tag: 'Reviewing' }>).basis
    if (basis._tag !== 'Recheck') throw new Error('Expected the scoped recheck')
    expect(basis.changed).toHaveLength(2)
    expect(basis.removed).toHaveLength(0)

    const partReviewer = yield* assigned(journal, accepted, piece)
    const partAgain = (yield* reviewed(journal, partReviewer, piece, currentFacts(partReviewer, piece, 'Holds', quoteFor('piece.txt')))).state
    expect(partAgain.tasks.get(piece)?.phase._tag).toBe('Done')
    expect(partAgain.tasks.get(chain.root)?.phase._tag).toBe('Reviewing')
    const parentReviewer = yield* assigned(journal, partAgain, chain.root)
    const parentAgain = (yield* reviewed(journal, parentReviewer, chain.root, currentFacts(parentReviewer, chain.root, 'Holds', quoteFor('piece.txt')))).state
    expect(parentAgain.tasks.get(chain.root)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null))))).toEqual(parentAgain)
  })))), 30_000)

test('an owner-accepted completion stays in the history after a recheck', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    const reported = yield* staffInput(journal, resultInput(working.state.read))
    const ready = yield* recordTaskCommands(journal, taskKey, reported.state.read, [])
    const child = yield* assigned(journal, ready.state, taskKey)
    const facts = {
      ...currentFacts(child, taskKey),
      findings: [{ text: Rationale.make('The task has no rule for this result.'), evidence: artifactQuote }],
    }
    const raised = (yield* reviewed(journal, child, taskKey, facts)).state
    expect(raised.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', reason: 'NoRule' })
    const why = Rationale.make('Accept the retained result as is.')
    const done = (yield* ownerInput(journal, { ...taskLine, read: raised.read, move: 'takeAsIs', input: { why } })).state
    expect(done.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner', why } })
    const firstEvent = done.tasks.get(taskKey)!.changedIn

    const accepted = yield* acceptDirection(journal, done, v2, latestAccepted(done))
    expect(recheckBasis(accepted).result.doneIn).toBe(firstEvent)
    expect(recheckBasis(accepted).result.accepted).toEqual({ _tag: 'Owner', why })
    const fresh = yield* assigned(journal, accepted, taskKey)
    const final = (yield* reviewed(journal, fresh, taskKey, changedFacts(fresh, taskKey))).state
    expect(final.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Reviewed' } })
    const history = Result.getOrThrow(historyOf(yield* journal.eventsAfter(readPosition(null))))
    expect(history.size).toBe(2)
    expect(history.get(firstEvent)).toMatchObject({ doneIn: firstEvent, accepted: { _tag: 'Owner', why } })
  })))), 30_000)

test('a superseding acceptance resets the retry basis so the next break is fresh', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const accepted = yield* accept(journal, done.state, v2)
    const brokenChild = yield* assigned(journal, accepted, taskKey)
    const broken = (yield* reviewed(journal, brokenChild, taskKey, changedFacts(brokenChild, taskKey, 'Breaks'))).state
    expect(broken.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Working' }, retryCount: 1 })
    const reported = yield* staffInput(journal, resultInput(broken.read))
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.state.read, [])).state
    expect(ready.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Reviewing' }, retryCount: 1 })

    const superseded = yield* acceptDirection(journal, ready, v3, latestAccepted(ready))
    expect(superseded.tasks.get(taskKey)).toMatchObject({
      retryCount: 0, direction: { value: v3 }, phase: { _tag: 'ReadyToReview', basis: { _tag: 'None' } },
    })
    const queued = (yield* recordTaskCommands(journal, taskKey, superseded.read, [])).state
    const child = yield* assigned(journal, queued, taskKey)
    const again = (yield* reviewed(journal, child, taskKey, currentFacts(child, taskKey, 'Breaks'))).state
    expect(again.tasks.get(taskKey)).toMatchObject({
      phase: { _tag: 'Working', attempt: { feedback: { _tag: 'Review' } } },
      retryCount: 1,
    })
  })))), 30_000)

test('a Working recheck adopts a later accepted direction when it next reports', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const accepted = yield* accept(journal, done.state, v2)
    const child = yield* assigned(journal, accepted, taskKey)
    const broken = (yield* reviewed(journal, child, taskKey, changedFacts(child, taskKey, 'Breaks'))).state
    expect(broken.tasks.get(taskKey)?.phase._tag).toBe('Working')

    const later = yield* acceptDirection(journal, broken, v3, latestAccepted(broken))
    expect(later.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Working' }, direction: { value: v2 } })
    const reported = (yield* staffInput(journal, resultInput(later.read))).state
    expect(reported.tasks.get(taskKey)).toMatchObject({
      phase: { _tag: 'ReadyToReview', basis: { _tag: 'None' } }, direction: { value: v3 },
    })
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const reviewer = yield* assigned(journal, ready, taskKey)
    const final = (yield* reviewed(journal, reviewer, taskKey, currentFacts(reviewer, taskKey))).state
    expect(final.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    expect(doneOutcomes(final).some((outcome) => 'rule' in outcome && outcome.rule.text === v3.standards[0]!.rules[0]!.text)).toBe(true)
  })))), 30_000)

test('a Sent recheck starts its next attempt under the later accepted direction', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const accepted = yield* accept(journal, done.state, v2)
    const child = yield* assigned(journal, accepted, taskKey)
    const broken = (yield* reviewed(journal, child, taskKey, changedFacts(child, taskKey, 'Breaks'))).state
    const ended = (yield* observeSession(journal, broken, session.key, 'Ended')).state
    expect(ended.tasks.get(taskKey)?.phase._tag).toBe('Sent')
    const replacement = yield* startReplacement(journal, ended)
    const live = workerSession(replacement)
    const later = yield* acceptDirection(journal, replacement, v3, latestAccepted(replacement))
    const working = (yield* staffInput(journal, { ...taskLine, read: later.read, move: 'next', input: {} }, live)).state
    expect(working.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'Working' }, direction: { value: v3 } })
    const workingPhase = working.tasks.get(taskKey)?.phase
    if (workingPhase?._tag !== 'Working') throw new Error('Expected the new attempt')
    const reported = (yield* staffInput(journal, resultInput(working.read, 7, workingPhase.attempt.number, 'Finished'), live)).state
    expect(reported.tasks.get(taskKey)).toMatchObject({ phase: { _tag: 'ReadyToReview', basis: { _tag: 'None' } }, direction: { value: v3 } })
    const ready = (yield* recordTaskCommands(journal, taskKey, reported.read, [])).state
    const reviewer = yield* assigned(journal, ready, taskKey, live)
    const final = (yield* reviewed(journal, reviewer, taskKey, currentFacts(reviewer, taskKey))).state
    expect(final.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
  })))), 30_000)

test('a parent whose collection changed after a child rework gets a full review', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const piece = TaskKey.make('task:changed-collection-piece')
    const chain = yield* openChain(journal, promptDirection, piece)
    const partDone = yield* finishPart(journal, chain.state, piece, 'piece.txt')
    const rootReviewer = yield* assigned(journal, partDone.state, chain.root)
    const rootDone = (yield* reviewed(journal, rootReviewer, chain.root, currentFacts(rootReviewer, chain.root, 'Holds', quoteFor('piece.txt')))).state

    const both = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      text: 'State the whole purpose under the new guidance.',
      standards: promptDirection.standards.map((standard) => ({
        ...standard, rules: standard.rules.map((item) => ({ ...item, text: 'Use the newly worded rule.' })),
      })),
    })
    const accepted = yield* acceptDirection(journal, rootDone, both, latestAccepted(rootDone))
    expect(accepted.tasks.get(chain.root)?.phase._tag).toBe('Split')
    expect(accepted.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'Recheck' } })
    const partChild = yield* assigned(journal, accepted, piece)
    const partBroken = (yield* reviewed(journal, partChild, piece, changedFacts(partChild, piece, 'Breaks', quoteFor('piece.txt')))).state
    expect(partBroken.tasks.get(piece)?.phase._tag).toBe('Working')
    const working = partBroken.tasks.get(piece)?.phase
    if (working?._tag !== 'Working') throw new Error('Expected the part to rework')
    const reworked = (yield* staffInput(journal, { line: 'Task', key: piece, read: partBroken.read, move: 'next', input: {
      attempt: working.attempt.number, summary: 'Reworked result',
      files: [{ path: 'piece.txt', image: { _tag: 'Present', contents: '9\n8' }, changed: [{ first: 1, last: 1 }] }],
    } })).state
    const ready = (yield* recordTaskCommands(journal, piece, reworked.read, [])).state
    const partReviewer = yield* assigned(journal, ready, piece)
    const partAgain = (yield* reviewed(journal, partReviewer, piece, currentFacts(partReviewer, piece, 'Holds', quoteForText('piece.txt', '9')))).state
    expect(partAgain.tasks.get(piece)?.phase._tag).toBe('Done')
    const parentPhase = partAgain.tasks.get(chain.root)?.phase
    expect(parentPhase).toMatchObject({ _tag: 'Reviewing', basis: { _tag: 'None' } })
    const parentReviewer = yield* assigned(journal, partAgain, chain.root)
    const parentAgain = (yield* reviewed(journal, parentReviewer, chain.root,
      currentFacts(parentReviewer, chain.root, 'Holds', quoteForText('piece.txt', '9')))).state
    expect(parentAgain.tasks.get(chain.root)?.phase._tag).toBe('Done')
  })))), 30_000)

test('a restored rule keeps its original artifact outcome when the basis is superseded', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* firstDone(journal)
    const accepted = yield* accept(journal, done.state, v2)
    const restored = yield* acceptDirection(journal, accepted, promptDirection, latestAccepted(accepted))
    const phase = restored.tasks.get(taskKey)?.phase
    expect(phase).toMatchObject({ _tag: 'ReadyToReview', basis: { _tag: 'Recheck', changed: [], removed: [] } })
    if (phase?._tag !== 'ReadyToReview' || phase.basis._tag !== 'Recheck') throw new Error('Expected the restored basis')
    expect(phase.basis.unaffected.filter((outcome) => 'rule' in outcome)).toHaveLength(1)
    const ready = (yield* recordTaskCommands(journal, taskKey, restored.read, [])).state
    const child = yield* assigned(journal, ready, taskKey)
    const final = (yield* reviewed(journal, child, taskKey, { outcomes: [], findings: [] })).state
    expect(final.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    expect(doneOutcomes(final).some((outcome) => 'rule' in outcome && outcome.rule.text === rule.text)).toBe(true)
  })))), 30_000)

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
  expect(phase.basis.changed.some((criterion) => criterion.text === promptDirection.standards[0]!.text)).toBe(false)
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
            input: { facts: { outcomes: [], findings: [] } },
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
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null))))).toEqual(state)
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
      // An unrelated acceptance leaves the Done artifact exactly as it was.
      expect(finished).toBe(false)
      expect(doneOutcomes(state)).toEqual(doneOutcomes(done.state))
      expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    }
    if (kind === 'mutant') {
      // The mutant model reopens; the real guard keeps the task Done.
      expect(state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null))))).toEqual(state)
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
      expect(basis.unaffected).toHaveLength(1)
      expect(finished).toBe(false)
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(readPosition(null))))).toEqual(state)
  })))), 30_000)

const versionOf = (tag: string) =>
  tag === 'V2' ? v2 : tag === 'V3' ? v3 : tag === 'Unrelated' ? unrelated : promptDirection
