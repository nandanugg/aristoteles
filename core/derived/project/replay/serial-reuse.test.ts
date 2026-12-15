import { stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import {
  Direction, EventNumber, ReadPosition, StaffSessionKey, TaskKey, staffedIn, taskReviewCriteria,
  type Project, type Task,
} from '../../../schema/project.ts'
import type { Committed, Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { create, host, open, ownerInput, session, staffInput, startSession, withJournal } from '../../../../src/store/project.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, send, taskKey } from '../../../../src/store/task.probe.ts'
import { readTrace, record } from './driver.ts'
import { expectConsistent } from './derivation.probe.ts'

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const piece = TaskKey.make('task:serial-piece')
const workerKey = StaffSessionKey.make('session:2')
const shared = 'shared.txt'
const taskLine = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})
const pairedDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Write the first part', role: host.key },
    { name: 'Begin the handoff', role: maker.key },
    { name: 'Finish the handoff', role: maker.key },
  ]),
})

const part = (
  task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = [], stage = 'Write the first part',
) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage, order: after.length
    ? { _tag: 'Serial' as const, after: after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const split = (...parts: ReturnType<typeof part>[]) => ({
  why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.', parts,
})
const file = (contents: string, changed: number, path = shared) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const quote = (line: number, contents: string, path = shared) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})

const begin = (journal: Journal, project: Project, key: typeof TaskKey.Type, live = session) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)
const report = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>,
  attempt: number, live = session,
) => staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {
  attempt, answer: 'Checked result', files: [result],
} }, live)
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
const rootFacts = (project: Project, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(taskKey)!).map((criterion) => ({
    _tag: verdict, ...(criterion._tag === 'Rule' ? { criterion } : { criterion }), evidence,
  })),
  findings: [],
})

// Work the part to the requested image and close its review with a fact it holds.
const finish = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof file>,
  evidence: unknown, live = session,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project : (yield* begin(journal, project, key, live)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* report(journal, working, key, result, current.attempt.number, live)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assigned(journal, ready.state, key)
  const completed = yield* reviewed(journal, reviewer, key, quoted(reviewer, key, evidence))
  return { ...completed, before: reviewer }
})

const openSerial = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, serialDirection)
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition',
    partition: split(part(first), part(second, after)),
  } })
  return root.state
})

const openHandoff = (journal: Journal, after: readonly typeof TaskKey.Type[]) => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const active = yield* activateTasks(journal, staffed, pairedDirection)
  const live = (yield* launchStaff(journal, active, 1, 2)).state
  const worker = live.sessions.get(workerKey)
  if (worker?._tag !== 'Live') throw new Error('Expected the maker session')
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...taskLine(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition',
    partition: split(part(first), part(second, after, 'Begin the handoff')),
  } })
  return { state: root.state, worker }
})

// The first part lands, the later part lands on the first result, then a review returns the first.
const prepare = (journal: Journal, splitState: Project, live = session) => Effect.gen(function* () {
  const doneFirst = yield* finish(journal, splitState, first, file('A1\nFACT\nC1', 3), quote(3, 'C1'))
  const firstReference = { task: first, doneIn: doneFirst.event.number }
  const doneLater = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'), live)
  const laterReference = { task: second, doneIn: doneLater.event.number }
  const reviewer = yield* assigned(journal, doneLater.state, taskKey)
  const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(
    reviewer, { ...quote(3, 'C1'), source: { _tag: 'Part', ...firstReference } }, 'Breaks'))
  return { state: returned.state, following: returned.following, firstReference, laterReference }
})

const repaired = {
  Unrelated: file('B1\nFACT\nC1repair', 3),
  SameLine: file('A1rep\nFACT\nC1', 1),
  ChangedFact: file('B1\nOVER\nC1', 2),
} as const
const repairedEvidence = {
  Unrelated: quote(1, 'B1'),
  SameLine: quote(1, 'A1rep'),
  ChangedFact: quote(1, 'B1'),
} as const

const collectionOf = (phase: Task['phase']) => phase._tag === 'ReadyToReview' && phase.result._tag === 'CollectedResults'
  ? phase.result : phase._tag === 'Reviewing' && phase.result._tag === 'CollectedResults' ? phase.result : undefined
const laterPhase = (state: Project, key: typeof TaskKey.Type) => state.tasks.get(key)?.phase

const executorCheck = 'parentReturnsExecutor'
for (const kind of ['success', 'fault', 'mutant'] as const) test('return executor witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const trace = readTrace(join(import.meta.dir, 'traces', executorCheck + '-' + kind + '.itf.json.gz'), executorCheck, kind)
    const action = trace.states.find((step) => step.action === 'back')
    const pickup = trace.states.find((step) => step.action === 'pickup')
    if (!action) throw new Error('Expected the return step in the model')
    const session = tagOf(action.state.session)
    const slot = tagOf(action.state.slot)
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const doneFirst = yield* finish(journal, opened.state, first, file('A1\nFACT\nC1', 1), quote(1, 'A1'))
    const doneSecond = yield* finish(journal, doneFirst.state, second, file('B1\nFACT\nC1', 1), quote(1, 'B1'), opened.worker)
    const secondReference = { task: second, doneIn: doneSecond.event.number }
    let state = doneSecond.state
    // A full slot means another subagent holds the role's single slot at pickup time.
    if (slot === 'Full') {
      const sentPiece = yield* send(journal, state.read, piece, maker)
      state = (yield* startChild(journal, sentPiece.state, piece, opened.worker, 'Work')).state
      expectConsistent(state)
    }
    if (session !== 'Live') state = (yield* observeSession(journal, state, workerKey, session as 'Paused' | 'Ended')).state
    const reviewer = yield* assigned(journal, state, taskKey)
    const returned = yield* reviewed(journal, reviewer, taskKey, rootFacts(
      reviewer, { ...quote(1, 'B1'), source: { _tag: 'Part', ...secondReference } }, 'Breaks'))
    const actual = laterPhase(returned.state, second)
    // A Done return joins the queue whatever the old session state; the mutant resumes a
    // paused part directly, which the production guard refuses.
    expect(tagOf(action.state.phase)).toBe(kind === 'mutant' ? 'Working' : 'Sent')
    expect(actual).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    let final = returned.state
    if (pickup) {
      // Pickup from the queue needs a live session serving the role and a free slot.
      let queue = returned.state
      let live = opened.worker
      if (session === 'Ended') {
        const freshKey = StaffSessionKey.make('session:3')
        const fresh = yield* startSession(journal, queue, {
          key: freshKey, staff: opened.worker.staff, address: opened.worker.address, staffedIn: staffedIn(queue),
        })
        queue = fresh.state
        live = fresh.state.sessions.get(freshKey) as typeof opened.worker
      } else if (session === 'Paused') {
        queue = (yield* observeSession(journal, queue, workerKey, 'Live')).state
        live = queue.sessions.get(workerKey) as typeof opened.worker
      }
      const picked = yield* Effect.result(startChild(journal, queue, second, live, 'Work'))
      if (slot === 'Full') {
        expect(picked).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
        expect(laterPhase(queue, second)).toMatchObject({ _tag: 'Sent' })
        final = queue
      } else {
        final = Result.getOrThrow(picked).state
        expect(laterPhase(final, second)).toMatchObject({ _tag: 'Working' })
      }
    }
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(final)
  })))))

const variants = {
  Unrelated: { result: repaired.Unrelated, evidence: repairedEvidence.Unrelated },
  SameLine: { result: repaired.SameLine, evidence: repairedEvidence.SameLine },
  ChangedFact: { result: repaired.ChangedFact, evidence: repairedEvidence.ChangedFact },
} as const
const reworked = { SameLine: file('B2\nFACT\nC1', 1), ChangedFact: file('B2\nOVER\nC1', 1) } as const
const reworkedEvidence = { SameLine: quote(2, 'FACT'), ChangedFact: quote(2, 'OVER') } as const
const variant = (value: string) => {
  const name = value as keyof typeof variants
  if (!(name in variants)) throw new Error('Unexpected repair variant: ' + value)
  return variants[name]
}
const tagOf = (value: unknown): string =>
  typeof value === 'string' ? value : String(record(value as never).tag)
const modelReference = (value: unknown, firstDone: typeof EventNumber.Type, firstRepaired: typeof EventNumber.Type, laterDone: typeof EventNumber.Type, laterReviewed: typeof EventNumber.Type) => {
  const reference = record(value as never)
  const doneIn = tagOf(reference.doneIn)
  return {
    task: reference.task === 'First' ? first : second,
    doneIn: doneIn === 'FirstDone' ? firstDone
      : doneIn === 'FirstRepaired' ? firstRepaired
      : doneIn === 'SecondDone' ? laterDone : laterReviewed,
  }
}
const modelParent = (state: Readonly<Record<string, unknown>>) => {
  if (typeof state.parent === 'string') return { tag: state.parent, value: undefined }
  const parent = record(state.parent as never)
  return { tag: String(parent.tag), value: parent.value }
}

for (const check of ['serialReuse', 'serialReuseFacts'] as const) for (const kind of ['success', 'fault', 'mutant'] as const) test(check + ' witness — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const initial = trace.states[0]!.state
    const edge = tagOf(initial.edge)
    const journal = yield* open(path)
    const splitState = yield* openSerial(journal, edge === 'Independent' ? [] : [first])
    const prepared = yield* prepare(journal, splitState)
    const firstDone = prepared.firstReference.doneIn
    const laterDone = prepared.laterReference.doneIn
    let state = prepared.state
    let firstRepaired = firstDone
    let laterReviewed = laterDone
    let blocked = false
    let decisions = 0
    let repairFollowing: Committed['following'] = []
    for (const step of trace.states.slice(1)) {
      if (!step.action) continue
      const modeled = step.state
      if (step.action === 'back') {
        expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
        expect(laterPhase(state, first)).toMatchObject({ _tag: 'Sent' })
        expectConsistent(state)
        continue
      }
      if (step.action === 'repair') {
        const repair = tagOf(modeled.repair)
        const chosen = variant(repair)
        const repeated = yield* finish(journal, state, first, chosen.result, chosen.evidence)
        firstRepaired = repeated.event.number
        repairFollowing = repeated.following
        state = repeated.state
        expectConsistent(state)
        continue
      }
      if (step.action === 'collect') {
        const collection = collectionOf(state.tasks.get(taskKey)!.phase)!
        expect(collection.results).toEqual([prepared.firstReference, prepared.laterReference])
        expectConsistent(state)
        continue
      }
      if (step.action === 'reuse') {
        decisions++
        const parent = modelParent(modeled)
        const returned = parent.tag === 'Returned'
        const phase = laterPhase(state, second)
        if (kind === 'mutant') {
          // The mutant reuses a later result whose checked basis changed; the journal returns it.
          expect(returned).toBe(false)
          expect(phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'None' } })
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
          expectConsistent(state)
          blocked = true
          break
        }
        if (returned) {
          // The part's own event carries the repair that invalidated its reviewed basis.
          expect(parent.value).toMatchObject({ repaired: 'First', doneIn: 'FirstRepaired' })
          const event = repairFollowing[0]
          if (event?.line !== 'Task' || event.from !== 'Done' || event.move !== 'back' || event.input._tag !== 'Reuse')
            throw new Error('Expected the part’s own reuse return')
          expect(event.input).toEqual({ _tag: 'Reuse', repaired: first, doneIn: firstRepaired })
          expect(phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'None' } })
          expect(state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Split' })
        } else {
          const references = (parent.value as readonly unknown[]).map((value) =>
            modelReference(value, firstDone, firstRepaired, laterDone, laterReviewed))
          expect([...collectionOf(state.tasks.get(taskKey)!.phase)!.results]).toEqual(references)
        }
        expectConsistent(state)
        continue
      }
      if (step.action === 'review') {
        const repair = tagOf(modeled.repair) as keyof typeof reworked
        const fresh = yield* finish(journal, state, second, reworked[repair], reworkedEvidence[repair])
        laterReviewed = fresh.event.number
        state = fresh.state
        expectConsistent(state)
        continue
      }
      if (step.action === 'again') {
        expect(collectionOf(state.tasks.get(taskKey)!.phase)!.results).toEqual([
          { task: first, doneIn: firstRepaired },
          { task: second, doneIn: laterReviewed },
        ])
        expectConsistent(state)
        continue
      }
      expectConsistent(state)
      throw new Error('Unexpected action from the model: ' + step.action)
    }
    expect(decisions).toBe(1)
    expect(blocked).toBe(kind === 'mutant')
    expectConsistent(state)
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))
