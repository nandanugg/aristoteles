import { expect, test } from 'bun:test'
import { journalGuidance, type Journal } from '../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../adapters/web/project.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, subscription, withJournal } from '../../src/store/project.probe.ts'
import { acceptStaffing, cliProposal, direction, evidence as proposalEvidence, majorRisk, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import { activateTasks, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, reviewAs, send, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { startChild } from '../actions/staff-session.ts'
import { recordTaskCommands } from '../actions/task.ts'
import {
  ApprovedFiles, Artifact, Direction, EventNumber, Name, ProposalKey, ProposalValue, Projection, ReadPosition, Staff, StaffSessionKey, StoredEvent, StoredEvents, Submission, TaskKey, acceptedVersion, taskReviewCriteria, type LiveSession, type Of, type Project,
} from '../schema/project.ts'
import { applyEvent, continueFolded, fold, foldWithHistory, historyOf, readPosition, type Folded } from './project.ts'
import { resolveResult } from './parent-review.ts'

const initial = ReadPosition.make(0)
const encode = Schema.encodeSync(StoredEvent)
const decode = Schema.decodeUnknownSync(StoredEvent, { onExcessProperty: 'error' })
const expectCode = (result: Result.Result<unknown, unknown>, code: string) =>
  expect(result).toMatchObject({ _tag: 'Failure', failure: { code } })

test('stored rows round-trip and the codec enforces line, move and read position', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const empty = yield* projectSnapshot(journal)
    expect(yield* Effect.promise(() => empty.json())).toEqual({ project: null, events: [], guidance: [] })
    const { event } = yield* create(journal)
    const row = encode(event)
    expect(decode(JSON.parse(JSON.stringify(row)))).toEqual(event)
    expect(() => decode({ ...row, ...taskLine })).toThrow()
    expect(() => decode({ ...row, move: 'back' })).toThrow()
    expect(() => decode({ ...row, from: 'Sent' })).toThrow()
    expect(() => decode({ ...row, read: 1 })).toThrow()
    expect(() => decode({ ...row, destination: 'Open' })).toThrow()
    expectCode(applyEvent(null, { ...event, number: EventNumber.make(2) }), 'InvalidInput')
  }))),
))

test('a Task line requires its own key and move input on both wires', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const request = resultInput(working.state.read)
    if (request.line !== 'Task' || request.move !== 'next') throw new Error('Expected a Task report')
    const key = ProposalKey.make('proposal:foreign')
    const input = { value: promptDirection }
    const read = Schema.decodeUnknownSync(Submission, { onExcessProperty: 'error' })
    // @ts-expect-error Task submissions require a TaskKey.
    const wrongRequestKey: Submission = { ...request, key }
    // @ts-expect-error Task reports cannot submit a Proposal's input.
    const wrongRequestInput: Submission = { ...request, input }
    expect(() => read(wrongRequestKey)).toThrow()
    expect(() => read(wrongRequestInput)).toThrow()
    expect(() => read({ ...request, line: { _tag: 'Task', key: taskKey } })).toThrow()

    const { event } = yield* staffInput(journal, request)
    if (event.line !== 'Task' || event.from !== 'Working' || event.move !== 'next') throw new Error('Expected a stored Task report')
    // @ts-expect-error Task events require a TaskKey.
    const wrongEventKey: StoredEvent = { ...event, key }
    // @ts-expect-error A Working Task cannot store a Proposal's input.
    const wrongEventInput: StoredEvent = { ...event, input }
    expect(() => decode(wrongEventKey)).toThrow()
    expect(() => decode(wrongEventInput)).toThrow()
  }))),
))

test('both write connections recheck a competing report under the append lock', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const first = yield* open(path)
    const second = yield* open(path)
    const working = yield* toWorking(first)
    const basis = readPosition(working.state)
    const request = resultInput(basis)
    const deliveries = yield* Effect.all([
      Effect.result(staffInput(first, request)), Effect.result(staffInput(second, request)),
    ], { concurrency: 'unbounded' })
    expect(deliveries.filter(Result.isSuccess)).toHaveLength(1)
    expectCode(deliveries.find(Result.isFailure)!, 'Stale')
    expect(yield* first.eventsAfter(basis)).toHaveLength(1)
    // The caller can recover a lost reply by fetching the committed row.
    expectCode(yield* Effect.result(staffInput(second, request)), 'Stale')
    expect(yield* second.eventsAfter(basis)).toHaveLength(1)
  }))),
))

test('a report refuses wrong authority, an invalid phase and a stale basis after back to the same attempt', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    const read = readPosition(working.state)
    const request = resultInput(read)
    expectCode(yield* Effect.result(staffInput(journal, { ...request, move: 'back' })), 'InvalidInput')
    expectCode(yield* Effect.result(staffInput(journal, request, { ...session, key: StaffSessionKey.make('session:other') })), 'RetiredSession')
    expectCode(yield* Effect.result(commandOutcomes(journal, read)), 'WrongMove')
    expect(yield* journal.eventsAfter(read)).toEqual([])
    const result = yield* staffInput(journal, request)
    const review = yield* commandOutcomes(journal, readPosition(result.state))
    const assigned = yield* startChild(journal, review.state, taskLine.key, session, 'Review')
    const back = yield* reportReview(journal, assigned.state, 'Breaks')
    expect(back.state.tasks.get(taskKey)).toMatchObject({ retryCount: 1, phase: { _tag: 'Working', attempt: { number: 1 } } })
    expectCode(yield* Effect.result(staffInput(journal, request)), 'Stale')
    expect(yield* journal.eventsAfter(readPosition(back.state))).toEqual([])
    expect((yield* staffInput(journal, resultInput(readPosition(back.state)))).state.phase._tag).toBe('Started')
  }))),
))

test('an unrelated record changing after the basis does not invalidate the addressed report', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const read = readPosition(working.state)
    yield* send(journal, read, TaskKey.make('task:unrelated'))
    const result = yield* staffInput(journal, resultInput(read))
    expect(Number(result.event.number)).toBe(read + 2)
  }))),
))

test('the page deduplicates notifications and catches up via the canonical snapshot and committed feed', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const working = yield* toWorking(journal)
    const after = readPosition(working.state)
    const changes: Projection[] = []
    const snap = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snap.json()), (state) => changes.push(state)))
    const result = yield* staffInput(journal, resultInput(after))
    const review = yield* commandOutcomes(journal, readPosition(result.state))
    expectCode(page.receive([review.event]), 'Stale')
    expect(page.current()).toEqual(working.state)
    const reopened = yield* open(path, 'Read')
    const response = yield* projectEvents(reopened, after)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => response.json())))).toEqual(review.state)
    page.receive([result.event, review.event])
    expect(changes).toEqual([review.state])
    const all = yield* reopened.eventsAfter(initial)
    expect(Result.getOrThrow(fold(all, null, journalGuidance(journal).snapshot()))).toEqual(page.current())
    const saved = Schema.encodeSync(Schema.Struct({
      project: Projection, events: StoredEvents,
      guidance: Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Unknown })),
    }))({
      project: page.current(), events: all,
      guidance: [...journalGuidance(journal).snapshot()].map(([key, value]) => ({ key, value: Schema.encodeSync(ProposalValue)(value) })),
    })
    expect(Result.getOrThrow(openPageProject(saved, () => {})).current()).toEqual(review.state)
    expect(() => Schema.decodeUnknownSync(Submission, { onExcessProperty: 'error' })({
      ...(resultInput(after)), actor: { _tag: 'Staff', key: 'staff:worker' },
    })).toThrow()
  }))),
))

const serialFirst = TaskKey.make('task:serial-first')
const serialSecond = TaskKey.make('task:serial-second')
const sharedFile = 'shared.txt'
const lineOf = (key: typeof TaskKey.Type) => ({ line: 'Task', key } as const)

const serialDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})

const serialPart = (task: typeof TaskKey.Type, after: readonly typeof TaskKey.Type[] = []) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write the first part', order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
})
const serialFile = (contents: string, changed: number) => ({
  path: sharedFile, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const serialQuote = (line: number, contents: string) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: sharedFile, lines: { first: line, last: line }, text: contents },
})
const reviewSerial = (journal: Journal, project: Project, key: typeof TaskKey.Type, findings: unknown) =>
  submit(journal, { ...lineOf(key), read: project.read, move: 'review', input: { findings } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, lineOf(key))) }),
  )
const serialFacts = (project: Project, key: typeof TaskKey.Type, evidence: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, criterion, evidence,
  })),
  notes: [],
})
const finishSerialPart = (
  journal: Journal, project: Project, key: typeof TaskKey.Type, result: ReturnType<typeof serialFile>, evidence: unknown,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project
    : (yield* staffInput(journal, { ...lineOf(key), read: project.read, move: 'next', input: {} }, session)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* staffInput(journal, { ...lineOf(key), read: working.read, move: 'next', input: {
    attempt: current.attempt.number, answer: 'Checked result', files: [result],
  } }, session)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = (yield* startChild(journal, ready.state, key, session, 'Review')).state
  const completed = yield* reviewSerial(journal, reviewer, key, serialFacts(reviewer, key, evidence))
  return { ...completed, before: reviewer }
})
const prepareSerialRepair = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, serialDirection)
  const { key, ...draft } = draftFor(active)
  const root = yield* ownerInput(journal, { ...lineOf(key), read: active.read, move: 'open', input: {
    ...draft, _tag: 'Partition', partition: {
      why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
      parts: [serialPart(serialFirst), serialPart(serialSecond, [serialFirst])],
    },
  } })
  const doneFirst = yield* finishSerialPart(journal, root.state, serialFirst, serialFile('A1\nFACT\nC1', 3), serialQuote(3, 'C1'))
  const doneLater = yield* finishSerialPart(journal, doneFirst.state, serialSecond, serialFile('B1\nFACT\nC1', 1), serialQuote(2, 'FACT'))
  const reviewer = (yield* startChild(journal, doneLater.state, taskKey, session, 'Review')).state
  const returned = yield* reviewSerial(journal, reviewer, taskKey, serialFacts(
    reviewer, taskKey, { ...serialQuote(3, 'C1'), source: { _tag: 'Part', task: serialFirst, doneIn: doneFirst.event.number } }, 'Breaks'))
  const repaired = yield* finishSerialPart(journal, returned.state, serialFirst, serialFile('B1\nFACT\nC1repair', 3), serialQuote(1, 'B1'))
  const events = yield* journal.eventsAfter(initial)
  return {
    events,
    prefix: events.filter((event) => event.number < repaired.event.number),
    suffix: [repaired.event, ...repaired.following],
    before: repaired.before,
    state: repaired.state,
    firstReference: { task: serialFirst, doneIn: doneFirst.event.number },
    repairedReference: { task: serialFirst, doneIn: repaired.event.number },
    snapshot: journalGuidance(journal).snapshot(),
  }
})

test('resolveResult preserves an earlier Done result from journal history after a later Done on the same task', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { events, state, firstReference, repairedReference, snapshot } = yield* prepareSerialRepair(journal)
    expect(state.tasks.get(serialFirst)?.phase).toMatchObject({ _tag: 'Done' })
    expect(Number(state.tasks.get(serialFirst)!.changedIn)).toBeGreaterThan(Number(firstReference.doneIn))
    const history = Result.getOrThrow(historyOf(events, snapshot))
    expect(history.completed.get(firstReference.doneIn)).toMatchObject({
      task: serialFirst, result: { result: { _tag: 'Attempt', files: [{ image: { contents: 'A1\nFACT\nC1' } }] } },
    })
    expect(resolveResult(state, history, firstReference)?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: 'A1\nFACT\nC1' } }],
    })
    expect(resolveResult(state, history, repairedReference)?.result).toMatchObject({
      _tag: 'Attempt', files: [{ image: { contents: 'B1\nFACT\nC1repair' } }],
    })
  })))))

test('openPageProject restores historical Done results across a page reload', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { events, state, firstReference, repairedReference, snapshot } = yield* prepareSerialRepair(journal)
    const history = Result.getOrThrow(historyOf(events, snapshot))
    const response = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => response.json()), () => {}))
    const restored = page.current()
    if (!restored) throw new Error('Expected the reloaded project')
    expect(resolveResult(restored, page.history(), firstReference)).toEqual(resolveResult(state, history, firstReference))
    expect(resolveResult(restored, page.history(), repairedReference)).toEqual(resolveResult(state, history, repairedReference))
  })))))

test('continueFolded extends a foldWithHistory prefix with a journal suffix to the same projection as folding from scratch', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { events, prefix, suffix, before, state, snapshot } = yield* prepareSerialRepair(journal)
    const base = Result.getOrThrow(foldWithHistory(prefix, null, snapshot))
    expect(base.state).toEqual(before)
    expect(Result.getOrThrow(continueFolded(suffix, base)).state).toEqual(state)
    expect(Result.getOrThrow(fold(events, null, snapshot))).toEqual(state)
  })))))

test('continueFolded refuses a caller-forged Folded history object not produced by foldWithHistory', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { prefix, suffix, before, snapshot } = yield* prepareSerialRepair(journal)
    const base = Result.getOrThrow(foldWithHistory(prefix, null, snapshot))
    const forged = { state: before, history: {
      completed: new Map(base.history.completed),
      meter: { reported: new Map(), openedAt: new Map(), spent: new Map(), added: new Map(), lastHeld: new Map() },
      guidance: new Map(), versions: new Map(), appliedIn: new Map(), snapshot: new Map(),
    } } as Folded
    expectCode(continueFolded(suffix, forged), 'InvalidInput')
  })))))

test('continueFolded refuses a shallow copy of a Folded result even with identical history fields', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { prefix, suffix, snapshot } = yield* prepareSerialRepair(journal)
    const base = Result.getOrThrow(foldWithHistory(prefix, null, snapshot))
    const copied = { ...base.history }
    expect(copied.completed.size).toBe(base.history.completed.size)
    expect(copied.meter.spent).toBe(base.history.meter.spent)
    expect(copied.guidance).toBe(base.history.guidance)
    expectCode(continueFolded(suffix, { state: base.state, history: copied }), 'InvalidInput')
  })))))

const approvedFiles = Schema.decodeUnknownSync(ApprovedFiles)([
  { path: 'AGENTS.md', hash: 'a'.repeat(64), before: 'Unmarked' },
])

const artifactDirection = (artifacts: readonly (typeof Artifact.Type)[]) => Schema.decodeUnknownSync(Direction)({
  ...Schema.encodeSync(Direction)(direction), standards: [], artifacts: artifacts.map((item) => Schema.encodeSync(Artifact)(item)),
})

test('Project.next on a Started project is refused with WrongMove', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, promptDirection)
    const refused = yield* Effect.result(ownerInput(journal, {
      read: started.read, line: 'Project', move: 'next', input: { files: approvedFiles },
    }))
    expectCode(refused, 'WrongMove')
  })))))

test('Accepting a direction proposal that adds an artifact preserves previously approved artifacts alongside the added one', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const source = Schema.decodeUnknownSync(Artifact)({ name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' })
    const report = Schema.decodeUnknownSync(Artifact)({ name: 'Report', brief: 'The published report', access: 'Write', count: 'One' })
    const ledger = Schema.decodeUnknownSync(Artifact)({ name: 'Ledger', brief: 'The ledger write', access: 'Write', count: 'One' })
    const opened = yield* create(journal)
    const started = yield* activateTasks(journal, opened.state, artifactDirection([source, report]))
    const current = [...started.proposals.values()].map(acceptedVersion).find((v) => v?.value._tag === 'Direction')
    if (!current || current.value._tag !== 'Direction') throw new Error('Expected an accepted direction')
    const key = ProposalKey.make('proposal:add-ledger')
    const line = { line: 'Proposal', key } as const
    const v2 = artifactDirection([source, report, ledger])
    const drafted = yield* cliProposal(journal, started, {
      ...line, move: 'open', input: {
        subject: { _tag: 'Onboarding' }, value: v2,
        previous: { _tag: 'Version', version: { kind: 'Direction', name: current.value.name, number: current.number } },
      },
    })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: v2 } })
    const proposal = submitted.state.proposals.get(key)!
    const live = [...submitted.state.sessions.values()].find((held) => held._tag === 'Live')
    if (live?._tag !== 'Live') throw new Error('Expected a live review session')
    const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...line, move: 'review', input: { findings: proposalEvidence('Holds'), risk: majorRisk() },
    }, { _tag: 'Review', ...line, session: live, queuedIn: proposal.changedIn })
    const accepted = yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })
    if (accepted.state.phase._tag !== 'Started') throw new Error('Expected Started project')
    expect(accepted.state.phase.artifacts).toContain(Name.make('Source'))
    expect(accepted.state.phase.artifacts).toContain(Name.make('Report'))
    expect(accepted.state.phase.artifacts).toContain(Name.make('Ledger'))
  })))))

test('fold refuses a journal cut after the head event of a grouped review report', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const hostStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
    })
    const queueStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
    })
    const pipelineStaff = Schema.decodeUnknownSync(Staff)({
      ...staff, key: 'staff:pipeline', roles: [pipeline.key],
      subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
    })
    const staged = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({
        name: 'Stage ' + index, role: host.key, reviewer: maker.key,
      }))),
    })
    const journal = yield* open(path)
    const created = yield* create(journal, [maker], hostStaff)
    const staffed = yield* acceptStaffing(journal, created.state, {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    const started = yield* activateTasks(journal, staffed, staged)
    const live = started.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing bound host session')
    const sa = TaskKey.make('task:cut-parent')
    const ra1 = TaskKey.make('task:cut-ra1')
    const ra2 = TaskKey.make('task:cut-ra2')
    const { key: ignored, ...draft } = draftFor(started, sa, host, maker)
    let state = (yield* ownerInput(journal, {
      read: started.read, ...lineOf(sa), move: 'open',
      input: {
        ...draft, _tag: 'Partition',
        partition: {
          why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
          parts: [ra1, ra2].map((task) => ({
            task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
            brief: 'Complete the part.', reviewer: draft.reviewer, labels: [],
            artifact: { _tag: 'None' as const }, stage: 'Stage 1',
            order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
          })),
        },
      },
    })).state
    const queue = (current: Project, key: Of<typeof TaskKey>, actor: LiveSession) => Effect.gen(function* () {
      let next = (yield* staffInput(journal, { read: current.read, ...lineOf(key), move: 'next', input: {} }, actor)).state
      next = (yield* staffInput(journal, { read: next.read, ...lineOf(key), move: 'next', input: {
        attempt: 1, answer: 'Result',
        files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      } }, actor)).state
      return (yield* recordTaskCommands(journal, key, next.read, [])).state
    })
    state = yield* queue(state, ra1, live)
    state = yield* queue(state, ra2, live)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    const phase = state.tasks.get(ra1)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group assignment')
    const factsFor = (key: Of<typeof TaskKey>) => {
      const evidence = {
        source: { _tag: 'None' as const },
        observed: { _tag: 'Quote' as const, file: key + '.txt', lines: { first: 1, last: 1 }, text: '7' },
      }
      return {
        outcomes: taskReviewCriteria(state, state.tasks.get(key)!).map((criterion) => ({
          _tag: 'Holds' as const, criterion, evidence,
        })),
        notes: [],
      }
    }
    const actor = { _tag: 'Review' as const, session: live, ...lineOf(ra1), queuedIn: phase.assignment.queuedIn }
    const reported = (yield* submit(journal, {
      read: state.read, ...lineOf(ra1), move: 'review',
      input: { members: [{ task: ra1, findings: factsFor(ra1) }, { task: ra2, findings: factsFor(ra2) }] },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
    const events = yield* journal.eventsAfter(initial)
    const head = events.findIndex((event) => event.number > state.read && event.line === 'Task' &&
      event.key === ra1 && event.from === 'Reviewing' && event.move === 'next')
    expect(head).toBeGreaterThan(0)
    const snapshot = journalGuidance(journal).snapshot()
    expect(fold(events.slice(0, head + 1), null, snapshot)).toMatchObject({ _tag: 'Failure' })
    expect(Result.getOrThrow(fold(events, null, snapshot))).toEqual(reported)
  })))))
