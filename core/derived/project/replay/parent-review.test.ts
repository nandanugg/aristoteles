import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { openPageProject, receiveProjectPayload, replaceProjectSnapshot } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { projectTaskWords } from '../../../../adapters/words/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, artifactQuote, draftFor, promptDirection, reviewAs, send, taskKey } from '../../../../src/store/task.probe.ts'
import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { Authority, recordObserved, submit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { Direction, EventNumber, PartResult, ReadPosition, StaffSessionKey, StoredEvent, TaskKey, taskDropRequest, outcomeCriterion, parentOf, taskMembership, taskReviewCriteria, type Project, type Task } from '../../../schema/project.ts'
import type { Committed, Journal } from '../../../services/project.ts'
import { applyEvent, fold, historyOf } from '../../../state/project.ts'
import { noHistory } from '../../../state/history.ts'
import { collectedReview, resolveResult } from '../../../state/parent-review.ts'
import { readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'
import { taskDuty } from '../../../derived/project/waits.ts'
import { picked } from './itf.probe.ts'

type TaskFields = Omit<Task, 'work' | 'phase'>
type Work<Tag extends Task['work']['_tag']> = Extract<Task['work'], { _tag: Tag }>
type Phase<Tag extends Task['phase']['_tag']> = Extract<Task['phase'], { _tag: Tag }>
type Pair<WorkTag extends Task['work']['_tag'], TaskPhase> = TaskFields & { work: Work<WorkTag>; phase: TaskPhase }
type Checked<Variant extends Task> = Variant

export type ValidTaskVariants = [Checked<Pair<'Leaf', Phase<'Working'>>>, Checked<Pair<'Parent', Phase<'Split'>>>]

// @ts-expect-error A split task has an owning partition.
export type SplitLeaf = Checked<Pair<'Leaf', Phase<'Split'>>>
// @ts-expect-error A partitioned task cannot begin a direct attempt.
export type WorkingParent = Checked<Pair<'Parent', Phase<'Working'>>>
// @ts-expect-error A leaf's completed result comes from its attempt.
export type LeafWithCollectedResults = Checked<Pair<'Leaf', Extract<Phase<'Done'>, { result: { _tag: 'CollectedResults' } }>>>
// @ts-expect-error A parent's completed result comes from its partition.
export type ParentWithAttempt = Checked<Pair<'Parent', Extract<Phase<'Done'>, { result: { _tag: 'Attempt' } }>>>

const historyAt = (journal: Journal) =>
  Effect.map(journal.eventsAfter(ReadPosition.make(0)), (events) => Result.getOrThrow(historyOf(events, journalGuidance(journal).snapshot())))

const direct = TaskKey.make('task:direct')
const handoff = TaskKey.make('task:handoff')
const piece = TaskKey.make('task:piece')
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)
const direction = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Work directly', role: host.key },
    { name: 'Hand off the work', role: host.key },
  ]),
})
type TestPartOrder =
  | { readonly _tag: 'Independent' }
  | { readonly _tag: 'Serial'; readonly after: readonly typeof TaskKey.Type[]; readonly needs: 'Result' | 'Finished' }
const part = (
  task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = [],
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage: 'Work directly', order: (after.length
    ? { _tag: 'Serial', after: after, needs: 'Result' }
    : { _tag: 'Independent' }) as TestPartOrder, why: 'This part fits one attempt.',
})
// `openPair` orders the second part behind the direct part: it needs the result
// when a dependency is named, and only its finished state otherwise.
const orderedPart = (task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[]) => ({
  ...part(task, after),
  order: (after.length
    ? { _tag: 'Serial', after: after, needs: 'Result' }
    : { _tag: 'Serial', after: [direct], needs: 'Finished' }) as TestPartOrder,
})
const split = (...parts: ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const report = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, files: string | readonly string[],
  attempt: number, changed = 1, contents = '7\n8', live = session,
) => staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {
  attempt, answer: 'Checked result', files: (typeof files === 'string' ? [files] : files).map((path) => ({
    path, image: { _tag: 'Present', contents }, changed: [{ first: changed, last: changed }],
  })),
} }, live)
const quote = (file: string) => ({ source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' } }) as const
const facts = (project: Project, key: typeof TaskKey.Type, file: string, outcome: 'Holds' | 'Breaks') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    ({ _tag: outcome, criterion, evidence: quote(file) })),
  findings: [],
})
const review = (journal: Journal, project: Project, key: typeof TaskKey.Type, value: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts: value } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )
const assigned = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)

const openPair = (
  journal: Journal, project: Project, second: typeof TaskKey.Type, resultDependencies?: readonly typeof TaskKey.Type[],
) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: project.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(direct), orderedPart(second, resultDependencies ?? [])),
  } })
  return root.state
})

// Two unordered parts keep separate images, so combining them must place every changed line.
const openFreePair = (journal: Journal, project: Project, second: typeof TaskKey.Type) => Effect.gen(function* () {
  const { key, ...draft } = draftFor(project)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: project.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(direct), part(second)),
  } })
  return root.state
})

const openBranches = (journal: Journal, project: Project) => Effect.gen(function* () {
  const root = yield* openPair(journal, project, handoff)
  const branch = yield* staffInput(journal, { ...taskLine(handoff), read: root.read, move: 'split',
    input: split(part(piece)) })
  return branch.state
})

test('parent review collects current inputs and preserves historical evidence across a cited return', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, direction))).state
    const snapshot = yield* projectSnapshot(journal)
    const initialPayload = yield* Effect.promise(() => snapshot.json())
    const page = Result.getOrThrow(openPageProject(initialPayload, () => {}))
    let state = yield* openBranches(journal, project)
    expect(taskReviewCriteria(state, state.tasks.get(taskKey)!).map(({ _tag }) => _tag)).toEqual(['Direction'])
    expect(taskReviewCriteria(state, state.tasks.get(direct)!).map(({ _tag }) => _tag)).toEqual(['Standard', 'Rule'])
    expect(taskReviewCriteria(state, state.tasks.get(handoff)!).map(({ _tag }) => _tag)).toEqual(['Standard'])
    expect(taskReviewCriteria(state, state.tasks.get(piece)!).map(({ _tag }) => _tag)).toEqual(['Rule'])

    const begin = (key: typeof TaskKey.Type) => staffInput(journal, { ...taskLine(key), read: state.read, move: 'next', input: {} })
    state = (yield* begin(direct)).state
    expectConsistent(state)
    state = (yield* report(journal, state, direct, ['direct.txt', 'shared.txt'], 1)).state
    expectConsistent(state)
    state = (yield* recordTaskCommands(journal, direct, state.read, [])).state
    expectConsistent(state)
    state = yield* assigned(journal, state, direct)
    expectConsistent(state)
    const rule = direction.standards[0]!.rules[0]!
    expect(yield* Effect.result(review(journal, state, direct, {
      outcomes: [{ _tag: 'Holds', criterion: rule, evidence: quote('direct.txt') }], findings: [],
    }))).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    state = (yield* review(journal, state, direct, facts(state, direct, 'direct.txt', 'Holds'))).state
    expectConsistent(state)
    const directDone = state.tasks.get(direct)
    expect(directDone?.phase._tag).toBe('Done')
    expect(state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(state.tasks.get(handoff)?.phase._tag).toBe('Split')

    state = (yield* begin(piece)).state
    expectConsistent(state)
    state = (yield* report(journal, state, piece, ['piece.txt', 'shared.txt'], 1)).state
    expectConsistent(state)
    state = (yield* recordTaskCommands(journal, piece, state.read, [])).state
    expectConsistent(state)
    state = yield* assigned(journal, state, piece)
    expectConsistent(state)
    const first = yield* review(journal, state, piece, facts(state, piece, 'piece.txt', 'Holds'))
    const childOnly = Result.getOrThrow(applyEvent(state, first.event))
    const assembly = first.following[0]
    if (assembly?.line !== 'Task' || assembly.from !== 'Split' || assembly.move !== 'next')
      throw new Error('Expected the explicit assembly event')
    expect(applyEvent(childOnly, { ...assembly, input: {
      results: [{ ...assembly.input.results[0], doneIn: EventNumber.make(first.event.number - 1) }],
    } })).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    state = first.state
    expectConsistent(state)
    expect(first.following.map(({ from, move }) => [from, move])).toEqual([['Split', 'next'], ['ReadyToReview', 'next']])
    const firstReview = state.tasks.get(handoff)?.phase
    if (firstReview?._tag !== 'Reviewing' || firstReview.result._tag !== 'CollectedResults') throw new Error('Expected collected review')
    const original = firstReview.result
    const originalReference = original.results[0]
    expect(originalReference).toEqual({ task: piece, doneIn: first.event.number })
    expect(original).not.toHaveProperty('files')
    const history = yield* historyAt(journal)
    const originalInputs = Result.getOrThrow(collectedReview(state, history, original))
    expect(resolveResult(state, history, { ...originalReference, task: direct })).toBeUndefined()
    const reportPosition = originalInputs[0]!.completion.result.reportedIn
    expect(resolveResult(state, history, { ...originalReference, doneIn: reportPosition })).toBeUndefined()
    expect(Schema.decodeUnknownResult(PartResult, { onExcessProperty: 'error' })({
      ...originalReference, reportedIn: reportPosition,
    })).toMatchObject({ _tag: 'Failure' })
    expect(taskMembership(state, state.tasks.get(piece)!)).toBe('Current')
    expect(parentOf(state, piece)?.key).toBe(handoff)
    expect(yield* Effect.result(recordObserved(journal, { _tag: 'Human' }, state.read, {
      ...taskLine(piece), from: 'Done', move: 'back', input: {
        _tag: 'Reuse', repaired: direct, doneIn: directDone!.changedIn,
      },
    }))).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })

    state = yield* assigned(journal, state, handoff)
    expectConsistent(state)
    expect(yield* Effect.result(review(journal, state, handoff, facts(state, handoff, 'direct.txt', 'Breaks'))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const before = state
    const breaks = facts(state, handoff, 'piece.txt', 'Breaks')
    const returned = yield* review(journal, state, handoff, {
      ...breaks, outcomes: breaks.outcomes.map((outcome) => ({ ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part', ...originalReference } } })),
    })
    state = returned.state
    expectConsistent(state)
    expect(returned.event).toMatchObject({ ...taskLine(handoff), from: 'Reviewing', move: 'back' })
    expect(returned.following).toMatchObject([{ ...taskLine(piece), from: 'Done', move: 'back' }])
    expect(state.tasks.get(handoff)?.phase._tag).toBe('Split')
    expect(state.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Sent',
      feedback: { _tag: 'Review', breaks: [{ evidence: { source: { _tag: 'Part', ...originalReference } } }] },
    })
    expect(state.tasks.get(piece)?.direction).toEqual(state.tasks.get(handoff)?.direction)
    const returnedHistory = yield* historyAt(journal)
    expect(Result.getOrThrow(collectedReview(state, returnedHistory, original))).toEqual(originalInputs)
    expect(projectTaskWords(state, state.tasks.get(handoff)!, null, returnedHistory))
      .toContain(`reported at ${reportPosition}, Done at ${originalReference.doneIn}`)
    expect(state.tasks.get(direct)).toEqual(directDone)
    expect(Result.isFailure(fold([returned.event], before, journalGuidance(journal).snapshot()))).toBe(true)

    state = (yield* beginPart(journal, state, piece)).state
    expectConsistent(state)
    state = (yield* report(journal, state, piece, ['piece.txt', 'shared.txt'], 2, 1, '7\nrepaired')).state
    expectConsistent(state)
    state = (yield* recordTaskCommands(journal, piece, state.read, [])).state
    expectConsistent(state)
    state = yield* assigned(journal, state, piece)
    expectConsistent(state)
    const repaired = yield* review(journal, state, piece, facts(state, piece, 'piece.txt', 'Holds'))
    const repairedHistory = yield* historyAt(journal)
    const repairedOnly = Result.getOrThrow(applyEvent(state, repaired.event, repairedHistory))
    const newCollection = repaired.following[0]
    if (newCollection?.line !== 'Task' || newCollection.from !== 'Split' || newCollection.move !== 'next')
      throw new Error('Expected a new collection event')
    expect(applyEvent(repairedOnly, { ...newCollection, input: { results: [originalReference] } }, repairedHistory))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'Stale' } })
    expect(Result.getOrThrow(collectedReview(repaired.state, repairedHistory, original))).toEqual(originalInputs)
    expect(resolveResult(repaired.state, repairedHistory, newCollection.input.results[0])?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: '7\nrepaired' } }, { image: { contents: '7\nrepaired' } }],
    })
    state = yield* assigned(journal, repaired.state, handoff)
    expectConsistent(state)
    const segment = yield* review(journal, state, handoff, facts(state, handoff, 'piece.txt', 'Holds'))
    expect(segment.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', result: { _tag: 'CollectedResults',
      results: [{ task: direct, doneIn: directDone?.changedIn }, { task: handoff, doneIn: segment.event.number }],
    } })
    state = yield* assigned(journal, segment.state, taskKey)
    expectConsistent(state)
    const samePath = facts(state, taskKey, 'shared.txt', 'Holds')
    expect(yield* Effect.result(review(journal, state, taskKey, samePath)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    const oldSource = { ...samePath, outcomes: samePath.outcomes.map((outcome) => ({
      ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part', ...originalReference } },
    })) }
    expect(yield* Effect.result(review(journal, state, taskKey, oldSource)))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    const pinned = { ...samePath, outcomes: samePath.outcomes.map((outcome) => ({
      ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part', ...newCollection.input.results[0]! } },
    })) }
    const done = yield* review(journal, state, taskKey, pinned)
    expect(done.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', outcomes: pinned.outcomes })
    expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    expect(done.state.tasks.get(direct)).toEqual(directDone)
    expect(done.state.tasks.get(handoff)?.phase._tag).toBe('Done')
    expect(done.state.tasks.get(piece)?.phase._tag).toBe('Done')
    expect(taskMembership(done.state, done.state.tasks.get(piece)!)).toBe('Current')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done.state)
    const events = yield* projectEvents(journal, project.read)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(done.state)
    const latestSnapshot = yield* projectSnapshot(journal)
    const latestPayload = yield* Effect.promise(() => latestSnapshot.json())
    const latestPage = Result.getOrThrow(openPageProject(latestPayload, () => {}))
    const refreshedPage = Result.getOrThrow(openPageProject(initialPayload, () => {}))
    const refreshed = Result.getOrThrow(replaceProjectSnapshot(refreshedPage, latestPayload))
    if (!refreshed) throw new Error('Expected the refreshed Project snapshot')
    const restored = latestPage.current()
    if (!restored) throw new Error('Expected the Project snapshot')
    expect(Result.getOrThrow(collectedReview(refreshed, refreshedPage.history(), original))).toEqual(originalInputs)
    expect(Result.getOrThrow(collectedReview(restored, latestPage.history(), original))).toEqual(originalInputs)
    expect(resolveResult(restored, latestPage.history(), originalReference)).toEqual(originalInputs[0]!.completion)
    expect(restored.tasks.get(piece)).not.toHaveProperty('history')
  })))),
)

const modelName = 'unevenReview'
const modelTasks = new Map<string, typeof TaskKey.Type>([
  ['Whole', taskKey], ['Direct', direct], ['Handoff', handoff], ['Piece', piece],
])
const evidenceFor = (name: string, file: string, pinned = direction) => {
  const standard = pinned.standards[0]!
  const evidence = quote(file)
  const holds = { _tag: 'Holds', evidence } as const
  switch (name) {
    case 'Rule': return { ...holds, criterion: standard.rules[0] }
    case 'Standard': return { ...holds, criterion: standard }
    case 'Direction': return { ...holds, criterion: { _tag: name, name: pinned.name, brief: pinned.brief } }
    default: throw new Error('Unexpected review criterion from the model')
  }
}

const withKnownBreaks = (files: readonly string[]) => Schema.decodeUnknownSync(Direction)({
  ...direction, standards: direction.standards.map((standard) => ({
    ...standard, rules: standard.rules.map((rule) => ({ ...rule, knownBreaks: files.map((file) => quote(file).observed) })),
  })),
})

for (const kind of ['success', 'fault', 'mutant'] as const) test('uneven review witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const trace = readTrace(join(import.meta.dir, 'traces', modelName + '-' + kind + '.itf.json.gz'), modelName, kind)
    const { plan, report: submitted } = trace.states[0]!.state
    const pinned = submitted === 'KnownChanged' || submitted === 'KnownUnchanged'
      ? withKnownBreaks(['direct.txt', 'piece.txt']) : direction
    const project = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, pinned))).state
    const wholeWork = plan === 'WholeWork'
    let state = wholeWork ? (yield* send(journal, project.read)).state : yield* openBranches(journal, project)
    let blocked = false
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      const name = picked(step.picks.task)
      const key = typeof name === 'string' ? modelTasks.get(name) : undefined
      const task = key && state.tasks.get(key)
      const modeled = step.state.tasks
      if (!task || !key || typeof name !== 'string' || !(modeled instanceof Map))
        throw new Error('Unexpected task observation from the model')
      const expected = modeled.get(name)
      if (!expected) throw new Error('The model task is absent')
      const phase = typeof expected === 'string' ? expected : record(expected).tag
      const higherDirect = key === direct || wholeWork
      const doesWork = higherDirect || key === piece
      const file = higherDirect ? 'direct.txt' : 'piece.txt'
      const changed = submitted === 'KnownChanged' ? 1 : 2
      if (step.action === 'prepare') {
        if (doesWork) {
          state = (yield* staffInput(journal, { ...taskLine(key), read: state.read, move: 'next', input: {} })).state
          expectConsistent(state)
          state = (yield* report(journal, state, key, file, 1, changed)).state
          expectConsistent(state)
          state = (yield* recordTaskCommands(journal, key, state.read, [])).state
          expectConsistent(state)
        }
        // Parent preparation is appended with the last direct Done event.
        expect(state.tasks.get(key)?.phase._tag).toBe(phase === 'Ready' ? 'Reviewing' : 'Split')
      } else if (step.action === 'review') {
        if (task.phase._tag !== 'Reviewing') throw new Error('Expected a reviewable task')
        if (task.phase.assignment._tag === 'Waiting') state = yield* assigned(journal, state, key)
        const criterion = String(picked(step.picks.criterion))
        const tier = key === taskKey ? 'Direction' : key === piece ? 'Rule' : 'Standard'
        const reportsRule = doesWork && criterion === tier
        const omitted = reportsRule && submitted === 'OmittedRule'
        const actionable = reportsRule && (submitted === 'NewBreak' || submitted === 'KnownChanged')
        const other = !reportsRule || criterion !== 'Rule' ? [evidenceFor(criterion, file, pinned)] : []
        const rules = reportsRule && !omitted ? [{
          ...evidenceFor('Rule', file, pinned), _tag: submitted === 'Complete' ? 'Holds' : 'Breaks',
        }] : []
        const result = yield* Effect.result(review(journal, state, key, { outcomes: [...other, ...rules], findings: [] }))
        if (Result.isFailure(result)) {
          expect(result.failure.code).toBe('InvalidEvidence')
          expect(yield* journal.eventsAfter(state.read)).toEqual([])
          if (kind === 'mutant' && phase === 'Done') { blocked = true; break }
          expect(phase).toBe(omitted ? 'Unfinished' : 'Ready')
        } else {
          state = result.success.state
          expectConsistent(state)
          const reviewed = state.tasks.get(key)
          const observed = reviewed?.phase
          if (actionable) {
            expect(observed?._tag).toBe('Working')
            if (kind === 'mutant' && phase === 'Done') { blocked = true; break }
            expect(phase).toBe('Unfinished')
          } else {
            expect(phase).toBe('Done')
            if (!reviewed || observed?._tag !== 'Done') throw new Error('Expected Done with recorded outcomes')
            const outcomes = record(record(expected).value!).outcomes
            if (!(outcomes instanceof Map)) throw new Error('Expected stored criterion outcomes from the model')
            expect(new Map(observed.outcomes.map((outcome) => [outcomeCriterion(outcome)._tag, outcome._tag])))
              .toEqual(outcomes)
            if (reportsRule && submitted === 'KnownUnchanged')
              expect(projectTaskWords(state, reviewed)).toContain(pinned.standards[0]!.rules[0]!.name + ': Breaks')
          }
        }
      } else throw new Error('Unexpected action from the model')
      expectConsistent(state)
    }
    expect(blocked).toBe(kind === 'mutant')
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

for (const tier of ['Direction', 'Standard'] as const) test('direct work requires its tier and its Rule — ' + tier, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, direction))).state
    const whole = tier === 'Direction'
    const key = whole ? taskKey : direct
    const sent = whole ? (yield* send(journal, project.read)).state : yield* openBranches(journal, project)
    expect(taskReviewCriteria(sent, sent.tasks.get(key)!).map(({ _tag }) => _tag)).toEqual([tier, 'Rule'])
    const working = yield* staffInput(journal, { ...taskLine(key), read: sent.read, move: 'next', input: {} })
    const reported = yield* report(journal, working.state, key, 'direct.txt', 1)
    const queued = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const ready = yield* assigned(journal, queued.state, key)
    const higher = evidenceFor(tier, 'direct.txt')
    const rule = evidenceFor('Rule', 'direct.txt')
    const submitFacts = (state: Project, outcomes: readonly unknown[]) => review(journal, state, key, { outcomes, findings: [] })

    expect(yield* Effect.result(submitFacts(ready, [higher])))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    expect(yield* journal.eventsAfter(ready.read)).toEqual([])
    const breakingRule = { ...rule, _tag: 'Breaks' }
    const returned = yield* submitFacts(ready, [higher, breakingRule])
    expect(returned.state.tasks.get(key)?.phase).toMatchObject({
      _tag: 'Working', attempt: { feedback: { _tag: 'Review', breaks: [breakingRule] } },
    })
    const repaired = yield* report(journal, returned.state, key, 'direct.txt', 1)
    const reviewed = yield* recordTaskCommands(journal, key, repaired.state.read, [])
    const retry = yield* assigned(journal, reviewed.state, key)
    const completed = yield* submitFacts(retry, [higher, rule])
    expect(completed.state.tasks.get(key)?.phase).toMatchObject({ _tag: 'Done', outcomes: [higher, rule] })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(completed.state)
  })))),
)

const finishDirectPart = (journal: Journal, state: Project, key: typeof TaskKey.Type, attempt: number) =>
  Effect.gen(function* () {
    const phase = state.tasks.get(key)?.phase
    const working = phase?._tag === 'Working' ? state
      : (yield* staffInput(journal, { ...taskLine(key), read: state.read, move: 'next', input: {} })).state
    const file = key === direct ? 'first.txt' : 'second.txt'
    const original = key === direct && attempt === 1
    const attemptNumber = phase?._tag === 'Working' ? phase.attempt.number : attempt
    const written = yield* report(journal, working, key, file, attemptNumber, original ? 2 : 1,
      attempt === 1 ? '7\n8' : '7\nrepaired')
    const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
    const reviewer = yield* assigned(journal, ready.state, key)
    const reviewed = facts(reviewer, key, file, 'Holds')
    const completed = yield* review(journal, reviewer, key, {
      ...reviewed, outcomes: reviewed.outcomes.map((outcome) => original && outcome.criterion._tag === 'Rule' ? { ...outcome, _tag: 'Breaks' } : outcome),
    })
    return { completed, before: Result.getOrThrow(applyEvent(reviewer, completed.event)) }
  })

test('an unplaceable collected edit is refused instead of being dropped', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, direction))).state
    let state = yield* openFreePair(journal, project, handoff)
    const work = (key: typeof TaskKey.Type, contents: string, changed: number) => Effect.gen(function* () {
      state = (yield* staffInput(journal, { ...taskLine(key), read: state.read, move: 'next', input: {} })).state
      expectConsistent(state)
      state = (yield* report(journal, state, key, ['shared.txt'], 1, changed, contents)).state
      expectConsistent(state)
      state = (yield* recordTaskCommands(journal, key, state.read, [])).state
      expectConsistent(state)
      state = yield* assigned(journal, state, key)
      expectConsistent(state)
      return yield* review(journal, state, key, facts(state, key, 'shared.txt', 'Holds'))
    })
    state = (yield* work(direct, '7\n8', 1)).state
    expectConsistent(state)
    const longer = yield* work(handoff, '7\n8\n9\n10', 4)
    state = longer.state
    expectConsistent(state)
    expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', result: { _tag: 'CollectedResults' } })
    const reviewer = yield* assigned(journal, state, taskKey)
    // The later part changed line 4, which the collected whole cannot place.
    const refused = yield* Effect.result(review(journal, reviewer, taskKey, facts(reviewer, taskKey, 'shared.txt', 'Holds')))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
    if (refused._tag !== 'Failure') throw new Error('Expected the unplaceable edit to be refused')
    expect(refused.failure.why).toContain('Place every changed line')
    expect(yield* journal.eventsAfter(reviewer.read)).toEqual([])
    expect(reviewer.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(reviewer)
  })))))

const collectEvent = (completion: Committed) => {  const event = completion.following[0]
  if (event?.line !== 'Task' || event.from !== 'Split' || event.move !== 'next')
    throw new Error('Expected a parent collection event')
  return event
}

for (const kind of ['success', 'fault', 'mutant'] as const) test('result collection witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'collectResults'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const journal = yield* open(path)
    const pinned = withKnownBreaks(['first.txt'])
    const project = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, pinned))).state
    const split = yield* openPair(journal, project, piece)
    const first = yield* finishDirectPart(journal, split, direct, 1)
    const second = yield* finishDirectPart(journal, first.completed.state, piece, 1)
    const originalEvent = collectEvent(second.completed)
    const [original, unchanged] = originalEvent.input.results
    if (!unchanged) throw new Error('Expected both direct parts')
    const originalMaterial = resolveResult(second.completed.state, yield* historyAt(journal), original)
    expect(originalMaterial?.outcomes).toContainEqual(expect.objectContaining({ _tag: 'Breaks', criterion: pinned.standards[0]!.rules[0] }))
    let state = second.completed.state
    let preview = second.before
    let event = originalEvent
    let revised = { ...original, doneIn: EventNumber.make(state.read + 100) }
    let blocked = false
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      if (step.action === 'back') {
        const reviewer = yield* assigned(journal, state, taskKey)
        const feedback = facts(reviewer, taskKey, 'first.txt', 'Breaks')
        state = (yield* review(journal, reviewer, taskKey, {
          ...feedback, outcomes: feedback.outcomes.map((outcome) => ({
            ...outcome, evidence: { ...outcome.evidence, source: { _tag: 'Part', ...original },
              observed: { ...outcome.evidence.observed, lines: { first: 2, last: 2 }, text: '8' } },
          })),
        })).state
        expect(state.tasks.get(direct)?.phase._tag).toBe('Sent')
        expect(state.tasks.get(direct)?.phase).toMatchObject({ feedback: { _tag: 'Review' } })
        state = (yield* beginPart(journal, state, direct)).state
        expectConsistent(state)
        preview = state
        event = { ...originalEvent, read: state.read, number: EventNumber.make(state.read + 1) }
      } else if (step.action === 'repair') {
        const repaired = yield* finishDirectPart(journal, state, direct, 2)
        event = collectEvent(repaired.completed)
        revised = event.input.results[0]
        preview = repaired.before
        state = repaired.completed.state
        expectConsistent(state)
      } else if (step.action === 'collect') {
        const requested = record(picked(step.picks.input)!)
        const reference = {
          task: requested.task === 'First' ? direct : piece,
          doneIn: requested.doneIn === 'FirstDone' ? original.doneIn
            : requested.doneIn === 'FirstReport' ? originalMaterial!.result.reportedIn : revised.doneIn,
        }
        const previewHistory = yield* historyAt(journal)
        const result = applyEvent(preview, { ...event, input: { results: [reference, unchanged] } }, previewHistory)
        const expectsReview = step.state.parent !== 'Split'
        if (Result.isSuccess(result)) {
          expect(expectsReview).toBe(true)
          expect(result.success.tasks.get(taskKey)?.phase).toMatchObject({
            _tag: 'ReadyToReview', result: { _tag: 'CollectedResults', results: [reference, unchanged] },
          })
        } else {
          const previewHistory = yield* historyAt(journal)
          const expectedRefusal = preview.tasks.get(direct)?.phase._tag !== 'Done' ? 'WrongMove'
            : resolveResult(preview, previewHistory, reference) ? 'Stale' : 'InvalidEvidence'
          expect(result.failure.code).toBe(expectedRefusal)
          if (kind === 'mutant' && expectsReview) { blocked = true; break }
          expect(expectsReview).toBe(false)
        }
      } else throw new Error('Unexpected collection action from the model')
      expect(resolveResult(state, yield* historyAt(journal), original)).toEqual(originalMaterial)
      expectConsistent(state)
    }
    expect(blocked).toBe(kind === 'mutant')
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

const otherPiece = TaskKey.make('task:other-piece')
const nestedDirection = Schema.decodeUnknownSync(Direction)({
  ...direction, ...stagesAndRelations(direction, [
    { name: 'Work directly', role: host.key },
    { name: 'Hand off the work', role: maker.key },
    { name: 'Finish the companion piece', role: host.key },
  ]),
})
const workerKey = StaffSessionKey.make('session:2')
const citationFile = 'piece.txt'

const openNested = (journal: Journal, pinned: Direction, children: ReturnType<typeof part>[]) => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const project = (yield* startWork(journal, yield* activateTasks(journal, staffed, pinned))).state
  const live = (yield* launchStaff(journal, project, 1, 2)).state
  const worker = live.sessions.get(workerKey)
  if (worker?._tag !== 'Live') throw new Error('Expected the piece executor')
  const { key, ...draft } = draftFor(live)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: live.read, move: 'open', input: {
    ...draft, _tag: 'Partition',
    partition: split(part(direct), part(handoff)),
  } })
  const branch = yield* staffInput(journal, { ...taskLine(handoff), read: root.state.read, move: 'split', input: split(...children) })
  const finish = (state: Project, key: typeof TaskKey.Type, files: string | readonly [string, ...string[]], attempt = 1, live = session) =>
    Effect.gen(function* () {
      const phase = state.tasks.get(key)?.phase
      const working = phase?._tag === 'Working' ? state
        : (yield* staffInput(journal, { ...taskLine(key), read: state.read, move: 'next', input: {} }, live)).state
      const attemptNumber = phase?._tag === 'Working' ? phase.attempt.number : attempt
      const written = yield* report(journal, working, key, files, attemptNumber, 1, '7\n8', live)
      const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
      const reviewer = yield* assigned(journal, ready.state, key)
      const file = typeof files === 'string' ? files : files[0]
      return yield* review(journal, reviewer, key, facts(reviewer, key, file, 'Holds'))
    })
  return { state: branch.state, worker, finish }
})

const prepareNestedReturn = (journal: Journal) => Effect.gen(function* () {
  const { state: split, worker, finish } = yield* openNested(journal, nestedDirection, [
    { ...part(piece), stage: 'Hand off the work' }, part(otherPiece),
  ])
  const sibling = yield* finish(split, direct, 'direct.txt')
  const earlier = yield* finish(sibling.state, piece, citationFile, 1, worker)
  const companion = yield* finish(earlier.state, otherPiece, citationFile)
  const older = { task: piece, doneIn: earlier.event.number }
  const withSource = (state: Project, key: typeof TaskKey.Type, reference?: typeof PartResult.Type, outcome: 'Holds' | 'Breaks' = 'Breaks') => {
    const reviewed = facts(state, key, citationFile, outcome)
    return { ...reviewed, outcomes: reviewed.outcomes.map(({ evidence, ...outcome }) => ({
      ...outcome, evidence: reference ? { ...evidence, source: { _tag: 'Part', ...reference } } : evidence,
    })) }
  }
  const reviewer = yield* assigned(journal, companion.state, handoff)
  const returned = yield* review(journal, reviewer, handoff, withSource(reviewer, handoff, older))
  const repaired = yield* finish(returned.state, piece, citationFile, 2, worker)
  const source = { task: piece, doneIn: repaired.event.number }
  const reviewing = yield* assigned(journal, repaired.state, handoff)
  const segment = yield* review(journal, reviewing, handoff, withSource(reviewing, handoff, source, 'Holds'))
  const collection = segment.following[0]
  if (collection?.line !== 'Task' || collection.from !== 'Split' || collection.move !== 'next')
    throw new Error('Expected the root collection event')
  const collectionBasis = Result.getOrThrow(applyEvent(reviewing, segment.event))
  const state = yield* assigned(journal, segment.state, taskKey)
  return { state, older, source, segment: segment.event.number, withSource, collection, collectionBasis, worker }
})

const replayFollowing = (
  journal: Journal, before: Project, alter: (following: Committed['following']) => Committed['following'],
): Journal => ({
  ...journal,
  transact: (edit) => journal.transact((prior, number) => Result.flatMap(edit(prior, number), ({ event, following }) => {
    const retained = alter(following)
    return Result.map(fold([event, ...retained], before, journalGuidance(journal).snapshot()), (state) => {
      if (!state) throw new Error('Expected a project projection')
      return { state, event, following: retained }
    })
  })),
})

for (const kind of ['success', 'fault', 'mutant'] as const) test('nested feedback batch witness — ' + kind, async () => {
  for (const executor of ['Live', 'Ended'] as const) {
    await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const name = 'feedbackChain'
    const trace = readTrace(join(import.meta.dir, 'traces', name + '-' + kind + '.itf.json.gz'), name, kind)
    const journal = yield* open(path)
    const prepared = yield* prepareNestedReturn(journal)
    let state = prepared.state
    if (executor === 'Ended') state = (yield* observeSession(journal, state, workerKey, 'Ended')).state
    const { older, source, segment, withSource, collection, collectionBasis, worker } = prepared
    const observed = new Set<string>()
    let current = state
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      if (step.action !== 'back' || !Array.isArray(step.state.batch)) throw new Error('Unexpected return step')
      const basis = record(picked(step.picks.basis)!)
      const citation = picked(step.picks.citation)
      const delivery = picked(step.picks.delivery)
      if (basis.doneIn === 'OlderSegment') {
        // The reviewer supplies leaf evidence. The intermediate Done position comes from the journal.
        const corrupt = { ...collection, input: {
          results: [collection.input.results[0], { task: handoff, doneIn: EventNumber.make(segment - 1) }] as const,
        } }
        expect(applyEvent(collectionBasis, corrupt)).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidEvidence' } })
        observed.add('StaleSegment')
        continue
      }
      if (basis.doneIn !== 'SegmentDone') throw new Error('Unexpected segment reference')
      const ref = citation === 'Unpinned' ? undefined : record(record(citation!).value!).doneIn === 'OlderPiece' ? older : source
      const replayed = delivery === 'AfterWhole' ? replayFollowing(journal, state, () => [])
        : delivery === 'AfterSegment' ? replayFollowing(journal, state, (entries) => entries.slice(0, 1)) : journal
      const result = yield* Effect.result(review(replayed, state, taskKey, withSource(state, taskKey, ref)))
      if (step.state.batch.length !== 3) {
        const code = ref !== source ? 'InvalidEvidence' : 'WrongMove'
        expect(result).toMatchObject({ _tag: 'Failure', failure: { code } })
        expect(yield* journal.eventsAfter(state.read)).toEqual([])
        observed.add(ref === older ? 'StalePiece' : !ref ? 'Ambiguous' : String(delivery))
        if (step.state.batch.length > 0) {
          expect(kind).toBe('mutant')
          expect(delivery).toBe('AfterSegment')
          expect(step.state.batch).toHaveLength(2)
          observed.add('BlockedMutant')
        }
        continue
      }
      const committed = Result.getOrThrow(result)
      const batch = [committed.event, ...committed.following]
      expect(batch.map((event) => event.line === 'Task' && [event.key, event.from, event.move])).toEqual([
        [taskKey, 'Reviewing', 'back'], [handoff, 'Done', 'back'], [piece, 'Done', 'back'],
      ])
      expect(yield* journal.eventsAfter(state.read)).toEqual(batch)
      expect(Result.getOrThrow(fold(batch, state, journalGuidance(journal).snapshot()))).toEqual(committed.state)
      const bypass = batch.map((event, index) => event.line === 'Task' && index === 1 ? { ...event, key: piece } : event)
      expect(fold(bypass, state, journalGuidance(journal).snapshot())).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
      current = committed.state
      expect(current.tasks.get(taskKey)?.phase._tag).toBe('Split')
      expect(current.tasks.get(handoff)?.phase).toMatchObject({ _tag: 'Split', feedback: {
        result: { _tag: 'CollectedResults', results: [source, { task: otherPiece }] },
        breaks: [{ evidence: { ...quote(citationFile), source: { _tag: 'Part', ...source } } }],
      } })
      const piecePhase = current.tasks.get(piece)?.phase
      if (piecePhase?._tag !== 'Sent' || piecePhase.feedback._tag !== 'Review')
        throw new Error('Expected the cited piece to join the queue')
      expect(piecePhase.feedback.breaks[0]).toMatchObject({ evidence: { source: { _tag: 'Part', ...source } } })
      // The old attempt feedback is history after the new routed break.
      expect(piecePhase.feedback.breaks).toHaveLength(2)
      expect(piecePhase.feedback.breaks[1]).toMatchObject({ criterion: { _tag: 'Standard' } })
      expect(current.tasks.get(piece)?.direction).toEqual(current.tasks.get(handoff)?.direction)
      expectConsistent(current)
    }
    if (kind === 'fault' && executor === 'Live') {
      expect(observed).toEqual(new Set(['StaleSegment', 'StalePiece', 'Ambiguous', 'AfterWhole', 'AfterSegment']))
      const paused = (yield* observeSession(journal, state, workerKey, 'Paused')).state
      // A paused executor does not hold a Done return: the part waits in the queue and a
      // pickup after the reset starts its fresh attempt from the feedback.
      const resumed = yield* review(journal, paused, taskKey, withSource(paused, taskKey, source))
      expect(resumed.state.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
      const reset = (yield* observeSession(journal, resumed.state, workerKey, 'Live')).state
      const picked = (yield* beginPart(journal, reset, piece, worker)).state
      expect(picked.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Working',
        attempt: { number: 3, actor: { key: workerKey } } })
      current = picked
    }
    if (kind === 'success') {
      expect(Number(current.read)).toBe(state.read + 3)
      const reopened = yield* open(path, 'Read')
      const response = yield* projectSnapshot(reopened)
      const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => response.json()), () => {}))
      const restored = page.current()
      const root = restored?.tasks.get(taskKey)
      if (!restored || root?.phase._tag !== 'Split' || root.phase.feedback._tag !== 'Review')
        throw new Error('Expected the returned parent after reload')
      const prior = Result.getOrThrow(collectedReview(restored, page.history(), root.phase.feedback.result))
      const branch = prior.find(({ reference }) => reference.task === handoff)
      expect(branch).toMatchObject({ reference: { task: handoff, doneIn: segment }, inputs: [{ reference: source }, { reference: { task: otherPiece } }] })
      expect(projectTaskWords(restored, root, null, page.history())).toContain(`Done at ${segment}`)
      expect(projectTaskWords(restored, root, null, page.history())).toContain(`Done at ${source.doneIn}`)
      expect(resolveResult(restored, page.history(), older)?.doneIn).toBe(older.doneIn)
    }
    expect(observed.has('BlockedMutant')).toBe(kind === 'mutant')
    for (const sibling of [direct, otherPiece]) expect(current.tasks.get(sibling)).toEqual(state.tasks.get(sibling))
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(current)
    }))))
  }
})

const spare = TaskKey.make('task:spare')
const multiDirection = Schema.decodeUnknownSync(Direction)({
  ...nestedDirection, ...stagesAndRelations(nestedDirection, [
    { name: 'Work directly', role: host.key },
    { name: 'Finish the companion piece', role: host.key },
    { name: 'Hand off the work', role: maker.key },
    { name: 'Finish the spare piece', role: host.key },
  ]),
  standards: [nestedDirection.standards[0], ...['First check', 'Second check'].map((name) => ({
    ...nestedDirection.standards[0], name, rules: [],
  }))],
})

for (const kind of ['success', 'fault', 'mutant'] as const) test('multiple return witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const name = 'parentReturns'
    const trace = readTrace(join(import.meta.dir, 'traces', name + '-' + kind + '.itf.json.gz'), name, kind)
    expect(trace.states[0]?.state.batch).toEqual([])
    const journal = yield* open(path)
    const tree = yield* openNested(journal, multiDirection, [
      part(otherPiece), { ...part(piece), stage: 'Hand off the work' }, part(spare),
    ])
    const sibling = yield* tree.finish(tree.state, direct, 'direct.txt')
    const first = yield* tree.finish(sibling.state, otherPiece, ['first.txt', 'shared.txt'])
    const second = yield* tree.finish(first.state, piece, ['second.txt', 'shared.txt'], 1, tree.worker)
    const unchanged = yield* tree.finish(second.state, spare, 'spare.txt')
    const before = yield* assigned(journal, unchanged.state, handoff)
    const firstRef = { _tag: 'Part' as const, task: otherPiece, doneIn: first.event.number }
    const secondRef = { _tag: 'Part' as const, task: piece, doneIn: second.event.number }
    const report = (citation: 'Ambiguous' | 'Stale' | 'Current') => {
      const secondQuote = quote('shared.txt')
      const evidence = [
        citation === 'Ambiguous' ? secondQuote : { ...secondQuote, source: citation === 'Stale'
          ? { ...secondRef, doneIn: EventNumber.make(secondRef.doneIn - 1) } : secondRef },
        { ...quote('first.txt'), source: firstRef },
        { ...quote('shared.txt'), source: firstRef },
      ]
      const reviewed = facts(before, handoff, 'first.txt', 'Breaks')
      expect(reviewed.outcomes).toHaveLength(evidence.length)
      return { ...reviewed, outcomes: reviewed.outcomes.map((outcome, index) => ({ ...outcome, evidence: evidence[index]! })) }
    }
    const observed = new Set<string>()
    let state = before
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      const citation = picked(step.picks.citation)
      const delivery = picked(step.picks.delivery)
      if (step.action !== 'back' || !Array.isArray(step.state.batch) ||
          (citation !== 'Current' && citation !== 'Stale' && citation !== 'Ambiguous'))
        throw new Error('Unexpected multi-part return step')
      const submitted = report(citation)
      const replayed = delivery === 'Short' ? replayFollowing(journal, before, (entries) => entries.slice(0, 1))
        : delivery === 'Reversed' ? replayFollowing(journal, before, (entries) => entries.map((entry, index) =>
          entry.line === 'Task' ? { ...entry, key: index === 0 ? piece : otherPiece } : entry))
        : journal
      const attempt = yield* Effect.result(review(replayed, before, handoff, submitted))
      if (citation !== 'Current' || delivery !== 'Complete') {
        expect(attempt).toMatchObject({ _tag: 'Failure', failure: { code: citation === 'Current' ? 'WrongMove' : 'InvalidEvidence' } })
        expect(yield* journal.eventsAfter(before.read)).toEqual([])
        observed.add(citation === 'Current' ? String(delivery) : citation)
        if (step.state.batch.length) {
          expect(kind).toBe('mutant')
          expect(delivery).toBe('Reversed')
          expect(step.state.batch).toHaveLength(3)
          observed.add('BlockedMutant')
        }
        continue
      }
      expect(step.state.batch).toHaveLength(3)
      const { event, following, state: returned } = Result.getOrThrow(attempt)
      const written = [event, ...following]
      expect(written.map((event) => event.line === 'Task' && [event.key, event.from, event.move])).toEqual([
        [handoff, 'Reviewing', 'back'], [otherPiece, 'Done', 'back'], [piece, 'Done', 'back'],
      ])
      expect(yield* journal.eventsAfter(before.read)).toEqual(written)
      expect(fold(written.slice(1), Result.getOrThrow(applyEvent(before, event)), journalGuidance(journal).snapshot())).toMatchObject({
        _tag: 'Failure', failure: { code: 'WrongMove' },
      })
      expect(returned.tasks.get(handoff)?.phase).toMatchObject({
        _tag: 'Split', feedback: { _tag: 'Review', breaks: submitted.outcomes },
      })
      if (event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'back')
        throw new Error('Expected the initiating review')
      if (!('facts' in event.input)) throw new Error('Expected the review facts')
      const breaks = event.input.facts.outcomes.filter((outcome) => outcome._tag === 'Breaks')
      for (const [key, scoped] of [[otherPiece, breaks.slice(1)], [piece, breaks.slice(0, 1)]] as const) {
        const phase = returned.tasks.get(key)?.phase
        if (phase?._tag !== 'Sent' || phase.feedback._tag !== 'Review')
          throw new Error('Expected scoped return feedback')
        expect([...phase.feedback.breaks]).toEqual(scoped)
        expect(returned.tasks.get(key)?.direction).toEqual(returned.tasks.get(handoff)?.direction)
      }
      state = returned
      expectConsistent(state)
    }
    if (kind === 'fault') {
      expect(observed).toEqual(new Set(['Ambiguous', 'Stale', 'Short', 'Reversed']))
      const paused = (yield* observeSession(journal, before, workerKey, 'Paused')).state
      // A paused part receives the break in the queue, the same as a live one.
      const resumed = yield* review(journal, paused, handoff, report('Current'))
      expect(resumed.state.tasks.get(piece)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
      expect(resumed.state.tasks.get(otherPiece)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
      const reset = (yield* observeSession(journal, resumed.state, workerKey, 'Live')).state
      state = reset
      expectConsistent(state)
    }
    if (kind === 'success') expect(Number(state.read)).toBe(before.read + 3)
    expect(observed.has('BlockedMutant')).toBe(kind === 'mutant')
    for (const key of [taskKey, direct, spare]) expect(state.tasks.get(key)).toEqual(before.tasks.get(key))
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))),
)

const dropInput = (project: Project, key: typeof TaskKey.Type) => ({
  ...taskLine(key), read: project.read, move: 'drop',
  input: { why: 'The sender has withdrawn this work.',
    found: { _tag: 'NotStarted' as const, evidence: [artifactQuote] } },
})
const beginPart = (journal: Journal, project: Project, key: typeof TaskKey.Type, live = session) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)
const finishPart = (journal: Journal, project: Project, key: typeof TaskKey.Type, file: string) => Effect.gen(function* () {
  const working = (yield* beginPart(journal, project, key)).state
  const reported = (yield* report(journal, working, key, file, 1)).state
  const ready = (yield* recordTaskCommands(journal, key, reported.read, [])).state
  const reviewer = yield* assigned(journal, ready, key)
  return yield* review(journal, reviewer, key, facts(reviewer, key, file, 'Holds'))
})
const finishFixture = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, direction))).state
  return yield* openPair(journal, active, handoff, after)
})

for (const kind of ['success', 'fault', 'mutant'] as const) test('parent finish witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const check = 'parentFinish'
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const journal = yield* open(path)
    const isMixed = trace.states[0]?.state.scenario === 'Mixed'
    const split = yield* finishFixture(journal, isMixed ? [] : [direct])
    if (kind === 'mutant') {
      const first = yield* finishPart(journal, split, direct, 'first.txt')
      expect(fold([{
        ...taskLine(taskKey), from: 'Split', move: 'next', input: { results: [{ task: direct, doneIn: first.event.number }] },
        actor: { _tag: 'Human' }, at: first.event.at, number: EventNumber.make(first.state.read + 1), read: first.state.read,
      }], first.state, journalGuidance(journal).snapshot())).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
      return
    }
    const first = (yield* staffInput(journal, dropInput(split, direct))).state
    const attempt = yield* Effect.result(beginPart(journal, first, handoff))
    if (isMixed) {
      // In this replay Dropped precedes Done. It also satisfies the order-only edge.
      expect(Result.isSuccess(attempt)).toBe(true)
      const working = Result.getOrThrow(attempt).state
      const written = (yield* report(journal, working, handoff, 'finished.txt', 1)).state
      const ready = (yield* recordTaskCommands(journal, handoff, written.read, [])).state
      const reviewer = yield* assigned(journal, ready, handoff)
      const finished = yield* review(journal, reviewer, handoff, facts(reviewer, handoff, 'finished.txt', 'Holds'))
      expect(finished.state.tasks.get(taskKey)?.phase).toMatchObject({
        _tag: 'Reviewing', result: { results: [{ task: handoff, doneIn: finished.event.number }] },
      })
      const assignedParent = yield* assigned(journal, finished.state, taskKey)
      const closed = yield* review(journal, assignedParent, taskKey, facts(assignedParent, taskKey, 'finished.txt', 'Holds'))
      expect(closed.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(closed.state)
    } else {
      expect(attempt).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
      expect(yield* Effect.result(ownerInput(journal, dropInput(first, taskKey))))
        .toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
      const unclaimed = (yield* staffInput(journal, dropInput(first, handoff))).state
      expect(unclaimed.tasks.get(taskKey)?.phase._tag).toBe('Split')
      const replacement = [TaskKey.make('task:new-first'), TaskKey.make('task:new-second')] as const
      const replaced = (yield* ownerInput(journal, { ...taskLine(taskKey), read: unclaimed.read, move: 'split',
        input: { why: 'Clarified scope.', reviewFit: 'One review.', parts: replacement.map((key) => part(key)) },
      })).state
      for (const old of [direct, handoff]) {
        expect(replaced.tasks.get(old)?.phase._tag).toBe('Dropped')
        expect(taskMembership(replaced, replaced.tasks.get(old)!)).toBe('Replaced')
      }
      const doneFirst = yield* finishPart(journal, replaced, replacement[0], 'new-first.txt')
      const doneSecond = yield* finishPart(journal, doneFirst.state, replacement[1], 'new-second.txt')
      expect(doneSecond.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing', result: {
        results: [{ task: replacement[0], doneIn: doneFirst.event.number }, { task: replacement[1], doneIn: doneSecond.event.number }],
      } })
      const ended = yield* ownerInput(journal, dropInput(doneSecond.state, taskKey))
      expect(ended.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(ended.state)
    }
  })))),
)

test('sender can drop a parent with only dropped parts', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const split = yield* finishFixture(journal, [])
    const first = (yield* staffInput(journal, dropInput(split, direct))).state
    const second = (yield* staffInput(journal, dropInput(first, handoff))).state
    const dropped = yield* ownerInput(journal, dropInput(second, taskKey))
    expect(dropped.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
  })))),
)

for (const path of ['confirm', 'end', 'report'] as const) test('assigned parent drop race — ' + path, () =>
  withJournal((database) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(database)
    const opened = yield* finishFixture(journal, [])
    const first = yield* finishPart(journal, opened, direct, 'first.txt')
    const mixed = (yield* staffInput(journal, dropInput(first.state, handoff))).state
    const assignment = yield* assigned(journal, mixed, taskKey)
    const reviewed = facts(assignment, taskKey, 'first.txt', 'Holds')
    if (path === 'report') {
      const done = yield* review(journal, assignment, taskKey, reviewed)
      expect(done.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
      expect(yield* Effect.result(ownerInput(journal, dropInput(done.state, taskKey)))).toMatchObject({ _tag: 'Failure' })
      return
    }
    const actor = reviewAs(assignment, taskLine(taskKey))
    const request = yield* ownerInput(journal, dropInput(assignment, taskKey))
    expect(request.state.tasks.get(taskKey)?.phase._tag).toBe('Requested')
    expect(taskDropRequest(request.state.tasks.get(taskKey)!)).toMatchObject({ _tag: 'Requested' })
    // A requested Review stop owes the staff whose session runs the review.
    expect(taskDuty(request.state.tasks.get(taskKey)!)).toBe('Staff')
    const blocked = yield* Effect.result(submit(journal, { ...taskLine(taskKey), read: assignment.read,
      move: 'review', input: { facts: reviewed },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) })))
    expect(blocked).toMatchObject({ _tag: 'Failure', failure: { why: expect.stringContaining('requested a stop') } })
    const closed = path === 'end' ? yield* observeSession(journal, request.state, session.key, 'Ended') :
      yield* submit(journal, { ...taskLine(taskKey), read: request.state.read,
        move: 'stopped', input: { _tag: 'Review', queuedIn: actor.queuedIn,
          found: { _tag: 'Finished', evidence: [artifactQuote] } },
      }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    expect(closed.following.map(({ move }) => move)).toEqual(path === 'end' ? ['close'] : [])
    expect(closed.state.tasks.get(taskKey)?.phase._tag).toBe('Dropped')
    expect(Result.getOrThrow(fold([closed.event, ...closed.following], request.state, journalGuidance(journal).snapshot()))).toEqual(closed.state)
  })))),
)

test('a requested drop counts for the parent only after the session end closes the part', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* finishFixture(journal, [])
    const first = yield* finishPart(journal, opened, direct, 'first.txt')
    const working = (yield* beginPart(journal, first.state, handoff)).state
    const pending = (yield* staffInput(journal, dropInput(working, handoff))).state
    expect(pending.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(pending.tasks.get(handoff)?.phase).toMatchObject({ _tag: 'Requested' })
    const ended = yield* observeSession(journal, pending, session.key, 'Ended')
    expect(ended.following.map(({ move }) => move)).toEqual(['close', 'next', 'next'])
    expect(ended.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', result: { results: [{ task: direct, doneIn: first.event.number }] },
    })
    expect(Result.getOrThrow(fold([ended.event, ...ended.following], pending, journalGuidance(journal).snapshot()))).toEqual(ended.state)
  })))),
)


test('shared-checkout interference is presented to the task sender', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* finishFixture(journal, [])
    const working = (yield* beginPart(journal, opened, direct)).state
    const raised = yield* staffInput(journal, { ...taskLine(direct), read: working.read, move: 'raise', input: {
      attempt: 1, reason: 'Interference', evidence: [quote('shared.txt')],
    } })
    expect(raised.state.tasks.get(direct)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'Interference' } })
    const { step } = yield* waitOnProject(journal, Effect.succeed(session.key), working.read)
    expect(step).toMatchObject({ for: 'Interference', subject: { task: { key: direct } } })
  })))),
)

test('a drop request over a stale parent collection is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* finishFixture(journal, [])
    const first = yield* finishPart(journal, opened, direct, 'left.txt')
    const second = yield* finishPart(journal, first.state, handoff, 'right.txt')
    const parentReview = yield* assigned(journal, second.state, taskKey)
    const part = parentReview.tasks.get(direct)!
    const stalePhase = part.work._tag === 'Parent'
      ? { _tag: 'Split' as const, feedback: { _tag: 'None' as const }, lastAttempt: { _tag: 'None' as const } }
      : { _tag: 'Sent' as const, feedback: { _tag: 'None' as const }, previous: { _tag: 'None' as const },
        lastAttempt: { _tag: 'None' as const } }
    const stale: Project = { ...parentReview, tasks: new Map(parentReview.tasks).set(direct, {
      ...part, phase: stalePhase, changedIn: EventNumber.make(Number(parentReview.read)),
    } as Task) }
    const event = Schema.decodeUnknownSync(StoredEvent)({
      line: 'Task', key: taskKey, from: 'Reviewing', move: 'drop', actor: { _tag: 'Human' },
      number: EventNumber.make(Number(parentReview.read) + 1), read: parentReview.read,
      at: new Date().toISOString(),
      input: { why: 'The collection changed.', found: { _tag: 'None' } },
    })
    expect(applyEvent(stale, event, noHistory)).toMatchObject({
      _tag: 'Failure', failure: { code: 'WrongMove' },
    })
  })))),
)
