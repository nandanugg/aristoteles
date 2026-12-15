import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload, replaceProjectSnapshot } from '../../../../adapters/web/app/project-state.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, Name, Projection, ProposalValue, ReadPosition, StoredEvents, TaskKey, taskReviewCriteria, type Of, type Project, type StoredEvent,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { continueFolded, fold, foldWithHistory, type Folded } from '../../../state/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey } from '../../../../src/store/task.probe.ts'

// The inverted B2 probe: the incremental fold resolves past results only from journal
// events it has seen, so one suffix with one base cannot be steered by a supplied map.

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const otherPiece = TaskKey.make('task:serial-other')
const shared = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})

const part = (
  task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = [],
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write the first part', order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const split = (...parts: ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const file = (contents: string, changed: number) => ({
  path: shared, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const quote = (line: number, contents: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: shared, lines: { first: line, last: line }, text: contents },
})

const begin = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, session)
const report = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>, attempt: number,
) => staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {
  attempt, answer: 'Checked result', files: [result],
} }, session)
const assigned = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
const reviewed = (journal: Journal, project: Project, key: typeof TaskKey.Type, facts: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )

const quoted = (project: Project, key: typeof TaskKey.Type, evidence: unknown) => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) =>
    criterion._tag === 'Rule' ? { _tag: 'Holds' as const, criterion, evidence }
      : { _tag: 'Holds' as const, criterion, evidence }),
  findings: [],
})
const rootFacts = (project: Project, evidence: unknown, verdict: 'Holds' | 'Breaks') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(taskKey)!).map((criterion) => ({
    _tag: verdict, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence,
  })),
  findings: [],
})

const finish = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>, evidence: unknown,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project : (yield* begin(journal, project, key)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* report(journal, working, key, result, current.attempt.number)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assigned(journal, ready.state, key)
  const completed = yield* reviewed(journal, reviewer, key, quoted(reviewer, key, evidence))
  return { ...completed, before: reviewer }
})

const openSerial = (journal: Journal) => Effect.gen(function* () {
  const active = (yield* startWork(journal, yield* activateTasks(journal, (yield* create(journal)).state, serialDirection))).state
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: split(part(first), part(second, [first])),
  } })
  return root.state
})

// The first part lands, the later part lands on the first result, then a review returns the first.
const prepare = (journal: Journal, splitState: Project) => Effect.gen(function* () {
  const doneFirst = yield* finish(journal, splitState, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
  const firstReference = { task: first, doneIn: doneFirst.event.number }
  const doneLater = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'))
  const reviewer = yield* assigned(journal, doneLater.state, taskKey)
  const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(
    reviewer, { ...quote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
  return { state: returned.state, firstReference }
})

const repairFirst = (journal: Journal, project: Project, key: typeof TaskKey.Type) =>
  finish(journal, project, key, file('B1\nFACT\nC1repair', 3), quote(1, 'B1'))

const Snapshot = Schema.Struct({ project: Projection, events: StoredEvents })
const wire = (
  project: Project, events: readonly StoredEvent[],
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => ({
  ...Schema.encodeSync(Snapshot)({ project, events }),
  guidance: [...guidance].map(([key, value]) => ({ key: String(key), value: Schema.encodeSync(ProposalValue)(value) })),
})
const openBase = (
  project: Project, events: readonly StoredEvent[],
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => Result.getOrThrow(openPageProject(wire(project, events, guidance), () => {}))

test('the same journal suffix folds the same whatever history a caller holds', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal)
    const prepared = yield* prepare(journal, splitState)
    const repaired = yield* repairFirst(journal, prepared.state, first)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const prefix = events.filter((event) => event.number < repaired.event.number)
    const suffix = [repaired.event, ...repaired.following]
    const encodedSuffix = Schema.encodeSync(StoredEvents)(suffix)

    // The journal prefix, folded once, is the only base the suffix extends.
    const base = Result.getOrThrow(foldWithHistory(prefix, null, journalGuidance(journal).snapshot()))
    expect(base.state).toEqual(repaired.before)
    expect(Result.getOrThrow(Result.map(continueFolded(suffix, base), ({ state }) => state)))
      .toEqual(repaired.state)
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(repaired.state)

    // The page folds the same prefix. Its history is a fresh map of frozen results, so
    // neither replacing an entry nor mutating one in place reaches the same suffix.
    const page = openBase(repaired.before!, prefix, journalGuidance(journal).snapshot())
    const held = page.history()
    const exposed = held.completed.get(prepared.firstReference.doneIn)!
    expect(Object.keys(held).sort()).toEqual(['appliedIn', 'completed', 'guidance', 'meter', 'snapshot', 'versions'])
    expect(Object.isFrozen(exposed)).toBe(true)
    expect(Reflect.set(exposed, 'task', otherPiece)).toBe(false)
    expect(Reflect.set(exposed.result.result, 'reportedIn', 0)).toBe(false)
    const changed = held.completed as unknown as Map<unknown, unknown>
    changed.set(prepared.firstReference.doneIn, { ...exposed, task: otherPiece })
    expect(Result.getOrThrow(receiveProjectPayload(page, encodedSuffix))).toEqual(repaired.state)

    // Two pages from the same snapshot and the same suffix project the same state even
    // after a caller mutates the history one of them returned.
    const clean = openBase(repaired.before!, prefix, journalGuidance(journal).snapshot())
    const tampered = openBase(repaired.before!, prefix, journalGuidance(journal).snapshot())
    const returned = tampered.history().completed.get(prepared.firstReference.doneIn)!
    expect(Reflect.set(returned, 'task', otherPiece)).toBe(false)
    expect(Result.getOrThrow(receiveProjectPayload(tampered, encodedSuffix)))
      .toEqual(Result.getOrThrow(receiveProjectPayload(clean, encodedSuffix)))

    // A bare projection is not a continuation origin; the page starts and replaces only
    // from the journal snapshot it folds itself.
    expect(openPageProject(Schema.encodeSync(Projection)(repaired.before!), () => {})).toMatchObject({
      _tag: 'Failure', failure: { code: 'InvalidInput' },
    })
    expect(replaceProjectSnapshot(clean, Schema.encodeSync(Projection)(repaired.state))).toMatchObject({
      _tag: 'Failure', failure: { code: 'InvalidInput' },
    })
    expect(openBase(repaired.before!, prefix, journalGuidance(journal).snapshot()).replace(Result.getOrThrow(foldWithHistory([], repaired.before!, journalGuidance(journal).snapshot()))))
      .toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })

    // A history map a caller assembles is not a fold result; the fold refuses it.
    const forged = { state: repaired.before, history: {
      completed: new Map(held.completed),
      meter: { reported: new Map(), openedAt: new Map(), spent: new Map(), added: new Map(), lastHeld: new Map() },
      guidance: new Map(), versions: new Map(), appliedIn: new Map(), snapshot: new Map(),
    } } as Folded
    expect(continueFolded(suffix, forged)).toMatchObject({ _tag: 'Failure', failure: { code: 'InvalidInput' } })
  })))))

test('the page refuses a snapshot that carries a compiled history instead of the journal', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal)
    const prepared = yield* prepare(journal, splitState)
    expect([...prepared.state.tasks.values()].some(({ phase }) => phase._tag === 'Done')).toBe(true)
    expect(openPageProject({ project: null, history: [] }, () => {})).toMatchObject({
      _tag: 'Failure', failure: { code: 'InvalidInput' },
    })
  })))))
