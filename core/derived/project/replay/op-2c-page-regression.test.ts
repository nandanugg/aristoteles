import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { openPageProject } from '../../../../adapters/web/app/project-state.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, Name, Projection, ProposalValue, ReadPosition, StoredEvents, TaskKey, taskReviewCriteria, type Of,
  type Project, type StoredEvent,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, taskKey } from '../../../../src/store/task.probe.ts'

// Codex review 4 · Brief 2C finding 3. The page's next fold reads its own private
// continuation state; what a consumer changes in the projection it is shown cannot steer
// the fold of the same journal suffix.

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const shared = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})

const part = (task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = []) => ({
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
  guidance: [...guidance].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
})
const openBase = (
  project: Project, events: readonly StoredEvent[],
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => Result.getOrThrow(openPageProject(wire(project, events, guidance), () => {}))

test('a consumer changing the page projection cannot change the fold of the same journal suffix', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal)
    const prepared = yield* prepare(journal, splitState)
    const repaired = yield* repairFirst(journal, prepared.state, first)
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const prefix = events.filter((event) => event.number < repaired.event.number)
    const suffix = [repaired.event, ...repaired.following]
    const clean = openBase(repaired.before!, prefix, journalGuidance(journal).snapshot())
    const tampered = openBase(repaired.before!, prefix, journalGuidance(journal).snapshot())
    // The exposed projection is a detached view: changing it changes nothing the fold reads.
    const shown = tampered.current()!
    expect(shown).not.toBe(tampered.current())
    expect(Reflect.get(shown.tasks, 'delete').call(shown.tasks, first)).toBe(true)
    const other = shown.tasks.get(second)
    if (other) Reflect.get(other.questions as unknown as object, 'clear').call(other.questions)
    expect(Result.getOrThrow(clean.receive(suffix))).toEqual(repaired.state)
    expect(Result.getOrThrow(tampered.receive(suffix))).toEqual(repaired.state)
    expect(tampered.current()!.tasks.has(first)).toBe(true)
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(repaired.state)
  })))))
