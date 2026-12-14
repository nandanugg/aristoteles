import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { recordTaskCommands } from '../../../actions/task.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, StaffSessionKey, TaskKey, staffOfSession, subagentCapacity,
  taskAdmission, taskReviewCriteria, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { create, host, open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, stagesAndRelations } from '../../../../src/store/proposal.probe.ts'
import { launchStaff, maker, sharedStaffing } from '../../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection, reviewAs, send, taskKey } from '../../../../src/store/task.probe.ts'

const first = TaskKey.make('task:serial-first')
const second = TaskKey.make('task:serial-second')
const piece = TaskKey.make('task:serial-piece')
const workerKey = StaffSessionKey.make('session:2')
const shared = 'shared.txt'
const taskLine = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const origin = ReadPosition.make(0)

const pairedDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [
    { name: 'Write the first part', role: host.key },
    { name: 'Begin the handoff', role: maker.key },
    { name: 'Finish the handoff', role: maker.key },
  ]),
})
const part = (task: Of<typeof TaskKey>, after: readonly Of<typeof TaskKey>[] = [], stage = 'Write the first part') => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
 reviewer: 'role:pipeline',
 labels: [], artifact: { _tag: 'None' as const },  stage, order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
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
const begin = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live = session) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {} }, live)
const report = (journal: Journal, project: Project, key: Of<typeof TaskKey>, result: ReturnType<typeof file>,
  attempt: number, live = session) =>
  staffInput(journal, { ...taskLine(key), read: project.read, move: 'next', input: {
    attempt, answer: 'Checked result', files: [result],
  } }, live)
const assigned = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
const reviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, facts: unknown) =>
  submit(journal, { ...taskLine(key), read: project.read, move: 'review', input: { facts } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed(reviewAs(project, taskLine(key))) }),
  )
const quoted = (project: Project, key: Of<typeof TaskKey>, evidence: unknown) => ({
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
const finish = (journal: Journal, project: Project, key: Of<typeof TaskKey>, result: ReturnType<typeof file>,
  evidence: unknown, live = session) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project : (yield* begin(journal, project, key, live)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* report(journal, working, key, result, current.attempt.number, live)
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* assigned(journal, ready.state, key)
  return { ...(yield* reviewed(journal, reviewer, key, quoted(reviewer, key, evidence))), before: reviewer }
})
const openHandoff = (journal: Journal, after: readonly Of<typeof TaskKey>[]) => Effect.gen(function* () {
  const staffed = yield* sharedStaffing(journal)
  const active = (yield* startWork(journal, yield* activateTasks(journal, staffed, pairedDirection))).state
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

// Finding 6: a direct review break is accepted while the worker is paused or ended.
for (const availability of ['Paused', 'Ended'] as const) test('a review break reaches a ' + availability + ' worker', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const forward = yield* finish(journal, opened.state, first, file('A1\nFACT', 1), quote(1, 'A1'))
    const working = yield* begin(journal, forward.state, second, opened.worker)
    const written = yield* report(journal, working.state, second, file('B1\nFACT', 1), 1, opened.worker)
    const ready = yield* recordTaskCommands(journal, second, written.state.read, [])
    const reviewer = yield* assigned(journal, ready.state, second)
    const observed = yield* observeSession(journal, reviewer, opened.worker.key, availability)
    const holds = quoted(observed.state, second, quote(1, 'B1'))
    const breaks = { ...holds, outcomes: holds.outcomes.map((outcome) => ({ ...outcome, _tag: 'Breaks' })) }
    const returned = yield* reviewed(journal, observed.state, second, breaks)
    expect(returned.event).toMatchObject({ ...taskLine(second), from: 'Reviewing', move: 'back' })
    // Paused holds the attempt in progress; ended work joins the queue as Sent.
    expect(returned.state.tasks.get(second)?.phase).toMatchObject(availability === 'Paused'
      ? { _tag: 'Working', attempt: { number: 1, actor: { key: opened.worker.key } } }
      : { _tag: 'Sent', feedback: { _tag: 'Review' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(returned.state)
  })))))

// Finding 7: a returned Done part never double-holds a one-slot staff, and its pickup checks capacity.
test('a Done return queues and pickup checks the one free slot', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* openHandoff(journal, [first])
    const a = yield* finish(journal, opened.state, first, file('A1\nFACT\nC1', 1), quote(1, 'A1'))
    const picked = yield* startChild(journal, a.state, second, opened.worker, 'Work')
    const b = yield* finish(journal, picked.state, second, file('B1\nFACT\nC1', 1), quote(2, 'FACT'), opened.worker)
    const unrelated = yield* send(journal, b.state.read, piece, maker)
    const busy = yield* startChild(journal, unrelated.state, piece, opened.worker, 'Work')
    const freedStaff = staffOfSession(busy.state, opened.worker)!
    expect(freedStaff.subagents._tag === 'Present' && Number(subagentCapacity(busy.state, freedStaff).usedSubagents) === Number(freedStaff.subagents.count)).toBe(true)
    const paused = yield* observeSession(journal, busy.state, opened.worker.key, 'Paused')
    const review = yield* assigned(journal, paused.state, taskKey)
    const cited = { ...quote(1, 'B1'), source: { _tag: 'Part', task: second, doneIn: b.event.number } }
    const returned = yield* reviewed(journal, review, taskKey, rootFacts(review, cited, 'Breaks'))
    // The returned part waits for its role; only the other working part holds the slot.
    expect(returned.state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent', feedback: { _tag: 'Review' } })
    expect(Number(subagentCapacity(returned.state, staffOfSession(returned.state, opened.worker)!).usedSubagents)).toBe(1)
    const live = (yield* observeSession(journal, returned.state, opened.worker.key, 'Live')).state
    const refused = yield* Effect.result(startChild(journal, live, second, live.sessions.get(workerKey) as typeof opened.worker, 'Work'))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'NoCapacity' } })
    expect(live.tasks.get(second)?.phase).toMatchObject({ _tag: 'Sent' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(live)
  })))))

// Finding 3: only an accepted contract binds; a newer draft does not suspend it.
const parentKey = TaskKey.make('task:sample')
const stages = ['Plan the change', 'Make the change', 'Check the result'] as const
const promises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
]
const contractPart = (key: string) => ({
  task: TaskKey.make('task:' + key), name: 'Part ' + key, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Plan the change',
  order: { _tag: 'Parallel' as const }, why: 'This part runs beside its sibling under the parent’s contract.',
})
const plan = (...parts: ReturnType<typeof contractPart>[]) => ({
  why: 'Run the parallel parts together.', reviewFit: 'The handoff fits one review.', parts,
})
const projectFor = (journal: Journal) => Effect.gen(function* () {
  const selected = Schema.decodeUnknownSync(Direction)({
    ...direction, standards: [], ...stagesAndRelations(direction, stages.map((name) => ({ name, role: direction.stages[0]!.role }))),
  })
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state, selected)
  return (yield* startWork(journal, active)).state
})
const openParent = (journal: Journal, project: Project, key: Of<typeof TaskKey>, partition: ReturnType<typeof plan>) =>
  Effect.gen(function* () {
    const { key: draftKey, ...draft } = draftFor(project, key)
    return (yield* ownerInput(journal, {
      line: 'Task', key: draftKey, read: project.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition },
    })).state
  })
const acceptContract = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, version: string) =>
  Effect.gen(function* () {
    const line = { line: 'Proposal', key: proposal } as const
    const value = { _tag: 'Contract' as const, promises: promises(version), basis: { _tag: 'None' as const } }
    const subject = { _tag: 'Contract' as const, parent: parentKey }
    const drafted = yield* cliProposal(journal, project, {
      ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } }, { _tag: 'Staff', session })
    const record = submitted.state.proposals.get(proposal)
    if (!record) throw new Error('Missing contract proposal')
    const assigned = yield* assignProposalReview(journal, record, session, submitted.state.read)
    const phase = assigned.state.proposals.get(proposal)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
    return (yield* cliProposal(journal, assigned.state, {
      ...line, move: 'review', input: { facts: evidence('Holds', 'Contract') },
    }, { _tag: 'Review', session, ...line, queuedIn: phase.assignment.queuedIn })).state
  })

test('an accepted contract admits a Parallel start while a newer version drafts', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    let project = yield* projectFor(journal)
    project = yield* openParent(journal, project, parentKey, plan(contractPart('draft-first'), contractPart('draft-second')))
    project = yield* acceptContract(journal, project, ProposalKey.make('proposal:contract-v1'), 'v1')
    const draft = { line: 'Proposal', key: ProposalKey.make('proposal:contract-v2') } as const
    const value = { _tag: 'Contract' as const, promises: promises('v2'), basis: { _tag: 'None' as const } }
    project = (yield* cliProposal(journal, project, {
      ...draft, move: 'open', input: { subject: { _tag: 'Contract' as const, parent: parentKey }, previous: { _tag: 'None' }, value },
    }, { _tag: 'Staff', session })).state
    expect(project.proposals.get(draft.key)?.phase._tag).toBe('Drafting')
    const part = TaskKey.make('task:draft-first')
    expect(taskAdmission(project, project.tasks.get(part)!)).toBe('Ready')
    const started = yield* begin(journal, project, part)
    expect(started.state.tasks.get(part)?.phase).toMatchObject({ _tag: 'Working' })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(started.state)
  })))))
