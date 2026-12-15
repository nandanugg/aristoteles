import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { projectSubmission } from '../../../adapters/web/project.ts'
import {
  create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../../src/store/project.probe.ts'
import { acceptStaffing, cliProposal, evidence, minorRisk, stagesAndRelations } from '../../../src/store/proposal.probe.ts'
import { maker } from '../../../src/store/staff-session.probe.ts'
import { activateTasks, draftFor, promptDirection, send } from '../../../src/store/task.probe.ts'
import { Authority, recordObserved, submit } from '../../actions/project.ts'
import { assignProposalReview } from '../../actions/proposal.ts'
import { observeSession, readOpenProject, startChild } from '../../actions/staff-session.ts'
import { assignTaskReview } from '../../actions/task-review.ts'
import { recordTaskCommands } from '../../actions/task.ts'
import {
  ContractText, Direction, ProposalKey, ReadPosition, Staff, StaffSessionKey, TaskKey,
  staffOfSession, staffedIn, subagentCapacity, taskReviewCriteria,
  type LiveSession, type Of, type Project,
} from '../../schema/project.ts'
import { journalGuidance, type Journal } from '../../services/project.ts'
import { hostTaskGroups, hostTaskQueue, nextHostReview } from '../../state/host-review.ts'
import { fold } from '../../state/project.ts'

const hostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
})
const queueStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
})
const pipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:pipeline', roles: [pipeline.key], subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
})
const staged = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({ name: 'Stage ' + index, role: host.key, reviewer: maker.key }))),
})
const line = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)
const queueWait = 'Wait for review in the host queue. The host opens the review.'

const ready = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], hostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const started = yield* activateTasks(journal, staffed, staged)
  const live = started.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  return { journal, project: started, live }
})

const openRoot = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  send(journal, project.read, key, host, maker)

const queued = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...line(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, {
      read: state.read, ...line(key), move: 'next', input: {
        attempt: 1, answer: 'Result',
        files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
      },
    }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const facts = (project: Project, key: Of<typeof TaskKey>, file = key + '.txt') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  const observed = { source: { _tag: 'None' as const }, observed: { _tag: 'Quote', file, lines: { first: 1, last: 1 }, text: '7' } } as const
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) => ({ _tag: 'Holds' as const, criterion, evidence: observed })),
    notes: [],
  }
}

const partition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  return {
    ...draft, _tag: 'Partition' as const,
    partition: {
      why: 'Place the work with the staff who do it.',
      reviewFit: 'The result fits one review.',
      parts: parts.map((task) => ({
        task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
        brief: 'Complete the part.', reviewer: draft.reviewer, labels: [],
        artifact: { _tag: 'None' as const }, stage: 'Stage 1',
        order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
      })),
    },
  }
}

const twoQueuedReviews = (path: string) => Effect.gen(function* () {
  const { journal, project, live } = yield* ready(path)
  const first = TaskKey.make('task:first')
  const second = TaskKey.make('task:second')
  const parent = TaskKey.make('task:second-parent')
  let state = (yield* openRoot(journal, project, first)).state
  // The child reviews under its direction, so it is a different group from the root.
  state = (yield* ownerInput(journal, {
    read: state.read, ...line(parent), move: 'open', input: partition([second], state, parent),
  })).state
  state = yield* queued(journal, state, first, live)
  state = yield* queued(journal, state, second, live)
  return { journal, state, live, first, second }
})

const openGroup = (journal: Journal, base: Project) => Effect.gen(function* () {
  const sa = TaskKey.make('task:group-parent')
  const ra1 = TaskKey.make('task:group-ra1')
  const ra2 = TaskKey.make('task:group-ra2')
  const rb = TaskKey.make('task:group-rb')
  const state = (yield* ownerInput(journal, {
    read: base.read, ...line(sa), move: 'open', input: partition([ra1, ra2], base, sa),
  })).state
  return { sa, ra1, ra2, rb, state }
})

const interleavedWaitingGroup = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* ready(path)
  const { ra1, ra2, rb, state: opened } = yield* openGroup(journal, base)
  let state = yield* queued(journal, opened, ra1, live)
  state = (yield* openRoot(journal, state, rb)).state
  state = yield* queued(journal, state, rb, live)
  state = yield* queued(journal, state, ra2, live)
  return { journal, state, live, ra1, ra2, rb }
})

const groupReview = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession,
  members: readonly { task: Of<typeof TaskKey>; findings: unknown }[],
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group assignment')
  const actor = { _tag: 'Review', session: live, ...line(key), queuedIn: phase.assignment.queuedIn } as const
  return (yield* submit(journal, {
    read: project.read, ...line(key), move: 'review', input: { members },
  }).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))).state
})

test('hostTaskQueue orders distinct waiting reviews by queue entry', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, first, second } = yield* twoQueuedReviews(path)
    expect(hostTaskQueue(state).map(({ key }) => key)).toEqual([first, second])
  })))))

test('nextHostReview returns the head of the waiting host queue', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, first } = yield* twoQueuedReviews(path)
    expect(nextHostReview(state)?.key).toBe(first)
  })))))

test('assignTaskReview refuses a waiting review behind the host queue head', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, live, second } = yield* twoQueuedReviews(path)
    const refused = yield* Effect.result(assignTaskReview(journal, state, second, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('recordObserved Task.assign enforces the host FIFO queue order in the fold', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, live, second } = yield* twoQueuedReviews(path)
    const forced = yield* Effect.result(recordObserved(journal, { _tag: 'Session', key: live.key }, state.read, {
      line: 'Task', key: second, from: 'Reviewing', move: 'assign', input: { staffedIn: staffedIn(state) },
    }))
    expect(forced).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(forced)) expect(String(forced.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('assignTaskReview assigns the host queue head so nextHostReview advances to the next waiting review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state: waiting, live, first, second } = yield* twoQueuedReviews(path)
    let state = (yield* assignTaskReview(journal, waiting, first, live)).state
    expect(state.tasks.get(first)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expect(nextHostReview(state)?.key).toBe(second)
    state = (yield* assignTaskReview(journal, state, second, live)).state
    expect(state.tasks.get(second)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('hostTaskGroups places a same-parent waiting group at its oldest member’s entry ahead of later unrelated reviews', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, ra1, ra2, rb } = yield* interleavedWaitingGroup(path)
    expect(hostTaskGroups(state).map(({ members }) => members.map(({ key }) => key))).toEqual([[ra1, ra2], [rb]])
    expect(hostTaskGroups(state)[0]?.head.key).toBe(ra1)
    expect(nextHostReview(state)?.key).toBe(ra1)
  })))))

test('startChild opens every member of a waiting review group in one append under one shared queuedIn token', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, live, ra1, ra2 } = yield* interleavedWaitingGroup(path)
    const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
    expect([dispatched.event, ...dispatched.following].map((event) =>
      event.line === 'Task' ? [event.key, event.move] : false))
      .toEqual([[ra1, 'assign'], [ra2, 'assign']])
    const head = dispatched.state.tasks.get(ra1)?.phase
    if (head?._tag !== 'Reviewing' || head.assignment._tag !== 'Assigned') throw new Error('Missing group head')
    for (const key of [ra1, ra2]) {
      const phase = dispatched.state.tasks.get(key)?.phase
      if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group member')
      expect(phase.assignment.queuedIn).toBe(head.assignment.queuedIn)
    }
  })))))

test('an assigned review group occupies one host subagent slot leaving the second slot free for an unrelated review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state: waiting, live, ra1, rb } = yield* interleavedWaitingGroup(path)
    let state = (yield* startChild(journal, waiting, ra1, live, 'Review')).state
    expect(Number(subagentCapacity(state, staffOfSession(state, live)!).usedSubagents)).toBe(1)
    state = (yield* assignTaskReview(journal, state, rb, live)).state
    expect(state.tasks.get(rb)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('a grouped review report lands a break only on the breaking member while completing the holding member', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    const broken = {
      ...facts(state, ra2),
      outcomes: facts(state, ra2).outcomes.map((outcome) => ({ ...outcome, _tag: 'Breaks' as const })),
    }
    state = yield* groupReview(journal, state, ra1, live, [
      { task: ra1, findings: facts(state, ra1) }, { task: ra2, findings: broken },
    ])
    expect(state.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(state.tasks.get(ra2)?.phase).toMatchObject({ _tag: 'Working', attempt: { feedback: { _tag: 'Review' } } })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(state)
  })))))

test('recordObserved refuses a lone Task.assign for the head of a multi-member waiting review group', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    const forced = yield* Effect.result(recordObserved(journal, { _tag: 'Session', key: live.key }, state.read, {
      line: 'Task', key: ra1, from: 'Reviewing', move: 'assign', input: { staffedIn: staffedIn(state) },
    }))
    expect(forced).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(forced)) expect(String(forced.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('fold refuses a journal cut after only the head assign event of a grouped review dispatch', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    const dispatched = yield* startChild(journal, state, ra1, live, 'Review')
    const events = yield* journal.eventsAfter(ReadPosition.make(0))
    const cut = events.slice(0, events.findIndex(({ number }) => number === dispatched.event.number) + 1)
    expect(Result.isFailure(fold(cut, null, journalGuidance(journal).snapshot()))).toBe(true)
    expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(dispatched.state)
  })))))

test('startChild refuses a non-head waiting review with the host queue wait', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, rb, state: opened } = yield* openGroup(journal, base)
    let state = (yield* openRoot(journal, opened, rb)).state
    state = yield* queued(journal, state, rb, live)
    state = yield* queued(journal, state, ra1, live)
    const direct = yield* Effect.result(startChild(journal, state, ra2, live, 'Review'))
    expect(direct).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(direct)) expect(String(direct.failure.why)).toBe(queueWait)
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  })))))

test('projectSubmission accepts a grouped review report to complete every member', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const { ra1, ra2, state: opened } = yield* openGroup(journal, base)
    let state = yield* queued(journal, opened, ra1, live)
    state = yield* queued(journal, state, ra2, live)
    state = (yield* startChild(journal, state, ra1, live, 'Review')).state
    const phase = state.tasks.get(ra1)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing group head')
    const members = [
      { task: ra1, findings: facts(state, ra1) },
      { task: ra2, findings: facts(state, ra2) },
    ]
    const actor = { _tag: 'Review' as const, session: live, line: 'Task' as const, key: ra1, queuedIn: phase.assignment.queuedIn }
    const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify({ read: state.read, line: 'Task', key: ra1, move: 'review', input: { members } }),
    })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
    expect(response.status).toBe(200)
    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(ra1)?.phase._tag).toBe('Done')
    expect(after.tasks.get(ra2)?.phase._tag).toBe('Done')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(after)
  })))))

const releasedSingleReview = (path: string) => Effect.gen(function* () {
  const { journal, state: waiting, live, first, second } = yield* twoQueuedReviews(path)
  const entry = waiting.tasks.get(first)?.phase
  if (entry?._tag !== 'Reviewing' || entry.assignment._tag !== 'Waiting') throw new Error('Missing first queue entry')
  let state = (yield* assignTaskReview(journal, waiting, first, live)).state
  state = (yield* observeSession(journal, state, live.key, 'Ended')).state
  return { journal, state, first, second, originalEntry: entry.assignment.queuedIn }
})

const startReplacementHost = (journal: Journal, state: Project) => Effect.gen(function* () {
  const replacement = { ...session, key: StaffSessionKey.make('session:replacement') }
  const started = (yield* startSession(journal, state, {
    key: replacement.key, staff: hostStaff.key, address: replacement.address, staffedIn: staffedIn(state),
  })).state
  const current = started.sessions.get(replacement.key)
  if (current?._tag !== 'Live') throw new Error('Missing replacement host session')
  return { state: started, current }
})

test('ending a session releases an assigned review to Waiting at its original queue entry', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, first, originalEntry } = yield* releasedSingleReview(path)
    expect(state.tasks.get(first)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: originalEntry },
    })
    expect(nextHostReview(state)?.key).toBe(first)
  })))))

test('a replacement host session cannot assign a later waiting review ahead of an earlier released review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state: released, second } = yield* releasedSingleReview(path)
    const { state, current } = yield* startReplacementHost(journal, released)
    const refused = yield* Effect.result(assignTaskReview(journal, state, second, current))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
  })))))

test('a replacement host session can assign a released review at the head of the host queue', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state: released, first } = yield* releasedSingleReview(path)
    const { state, current } = yield* startReplacementHost(journal, released)
    const assigned = (yield* assignTaskReview(journal, state, first, current)).state
    expect(assigned.tasks.get(first)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor: { key: current.key } },
    })
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(assigned)
  })))))

const fifoPart = (task: Of<typeof TaskKey>) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] }, brief: 'Complete the part.',
  reviewer: maker.key,
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Stage 1', order: { _tag: 'Independent' } as const, why: 'This part fits one attempt.',
})
const contractLine = (key: string) => ({ line: 'Proposal', key: ProposalKey.make(key) } as const)
const contractValue = (text: string) => ({
  _tag: 'Contract' as const, promises: [ContractText.make(text)], basis: { _tag: 'None' as const },
})
const draftContract = (
  journal: Journal, project: Project, proposalLine: ReturnType<typeof contractLine>,
  parent: Of<typeof TaskKey>, live: LiveSession, text: string,
) => cliProposal(journal, project, {
  ...proposalLine, move: 'open',
  input: { subject: { _tag: 'Contract', parent }, previous: { _tag: 'None' }, value: contractValue(text) },
}, { _tag: 'Staff', session: live })
const submitContract = (
  journal: Journal, project: Project, proposalLine: ReturnType<typeof contractLine>, text: string, live: LiveSession,
) => cliProposal(journal, project, {
  ...proposalLine, move: 'submit', input: { value: contractValue(text) },
}, { _tag: 'Staff', session: live })

const openContractParent = (journal: Journal, base: Project, parent: Of<typeof TaskKey>, parts: readonly Of<typeof TaskKey>[]) => {
  const { key: ignored, ...draft } = draftFor(base, parent, host, maker)
  return ownerInput(journal, {
    ...line(parent), read: base.read, move: 'open', input: {
      ...draft, _tag: 'Partition',
      partition: {
        why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
        parts: parts.map(fifoPart),
      },
    },
  })
}

const contractAheadOfTask = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* ready(path)
  const parent = TaskKey.make('task:fifo-contract-parent')
  const opened = (yield* openContractParent(journal, base, parent, [TaskKey.make('task:fifo-c1'), TaskKey.make('task:fifo-c2')])).state
  const contract = contractLine('proposal:fifo-contract-first')
  const drafted = yield* draftContract(journal, opened, contract, parent, live, 'The first part supplies the second.')
  const submitted = yield* submitContract(journal, drafted.state, contract, 'The first part supplies the second.', live)
  const record = submitted.state.proposals.get(contract.key)
  if (!record) throw new Error('Missing contract proposal')
  const task = TaskKey.make('task:fifo-later-root')
  let state = (yield* openRoot(journal, submitted.state, task)).state
  state = yield* queued(journal, state, task, live)
  return { journal, state, live, contract, record, task }
})

const taskAheadOfContract = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* ready(path)
  const parent = TaskKey.make('task:fifo-contract-parent-later')
  const opened = (yield* openContractParent(journal, base, parent, [TaskKey.make('task:fifo-l1'), TaskKey.make('task:fifo-l2')])).state
  const task = TaskKey.make('task:fifo-earlier-root')
  let state = (yield* openRoot(journal, opened, task)).state
  state = yield* queued(journal, state, task, live)
  const contract = contractLine('proposal:fifo-contract-later')
  const drafted = yield* draftContract(journal, state, contract, parent, live, 'The first part supplies the second.')
  const submitted = yield* submitContract(journal, drafted.state, contract, 'The first part supplies the second.', live)
  const record = submitted.state.proposals.get(contract.key)
  if (!record) throw new Error('Missing contract proposal')
  return { journal, state: submitted.state, live, contract, record, task }
})

test('an earlier contract review blocks a later task review in the shared host FIFO', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, live, task } = yield* contractAheadOfTask(path)
    const refused = yield* Effect.result(assignTaskReview(journal, state, task, live))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
  })))))

test('a later task review becomes assignable once the earlier contract review completes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, live, contract, record, task } = yield* contractAheadOfTask(path)
    const assigned = yield* assignProposalReview(journal, record, session, state.read)
    const phase = assigned.state.proposals.get(contract.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing contract review')
    const reviewed = yield* cliProposal(journal, assigned.state, {
      ...contract, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
    }, { _tag: 'Review', session: live, ...contract, queuedIn: phase.assignment.queuedIn })
    const taskAssigned = yield* assignTaskReview(journal, reviewed.state, task, live)
    expect(taskAssigned.state.tasks.get(task)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('an earlier task review blocks a later contract review in the shared host FIFO', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, record } = yield* taskAheadOfContract(path)
    const refused = yield* Effect.result(assignProposalReview(journal, record, session, state.read))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    if (Result.isFailure(refused)) expect(String(refused.failure.why)).toBe(queueWait)
  })))))

test('a later contract review becomes assignable once the earlier task review is assigned', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, live, contract, record, task } = yield* taskAheadOfContract(path)
    const taskAssigned = yield* assignTaskReview(journal, state, task, live)
    const assigned = yield* assignProposalReview(journal, record, session, taskAssigned.state.read)
    expect(assigned.state.proposals.get(contract.key)?.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Assigned' } })
  })))))

test('a contract submission rechecks the parent role’s current authority', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, project: base, live } = yield* ready(path)
    const parent = TaskKey.make('task:fifo-authority-parent')
    const opened = (yield* openContractParent(journal, base, parent, [TaskKey.make('task:fifo-a1'), TaskKey.make('task:fifo-a2')])).state
    const contract = contractLine('proposal:fifo-authority')
    const drafted = yield* draftContract(journal, opened, contract, parent, live, 'The first part supplies the second.')
    const other = StaffSessionKey.make('session:other-contract')
    const started = (yield* startSession(journal, drafted.state, {
      key: other, staff: queueStaff.key, address: session.address, staffedIn: staffedIn(drafted.state),
    })).state
    const otherLive = started.sessions.get(other)
    if (otherLive?._tag !== 'Live') throw new Error('Missing the other staff session')
    const refused = yield* Effect.result(submitContract(journal, started, contract, 'The first part supplies the second.', otherLive))
    expect(refused).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongActor' } })
    expect(started.proposals.get(contract.key)?.phase._tag).toBe('Drafting')
  })))))

const dispatchedGroupJournal = (path: string) => Effect.gen(function* () {
  const { journal, state: waiting, live, ra1, ra2 } = yield* interleavedWaitingGroup(path)
  const state = (yield* startChild(journal, waiting, ra1, live, 'Review')).state
  const events = yield* journal.eventsAfter(ReadPosition.make(0))
  return { journal, state, events, ra1, ra2 }
})

test('a full journal replay derives the same host FIFO queue as the live scheduler state', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, events } = yield* dispatchedGroupJournal(path)
    const replayed = Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))!
    expect(hostTaskQueue(replayed).map(({ key }) => key)).toEqual(hostTaskQueue(state).map(({ key }) => key))
    expect(nextHostReview(replayed)?.key).toBe(nextHostReview(state)?.key)
  })))))

test('each recorded host review head assignment in the journal matches nextHostReview at its prefix', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, events, ra1, ra2 } = yield* dispatchedGroupJournal(path)
    const assigned: Of<typeof TaskKey>[] = []
    for (const [index, event] of events.entries()) {
      if (event.line !== 'Task' || event.from !== 'Reviewing' || event.move !== 'assign') continue
      if (event.key !== ra2)
        expect(nextHostReview(Result.getOrThrow(fold(events.slice(0, index), null, journalGuidance(journal).snapshot()))!)?.key).toBe(event.key)
      assigned.push(event.key)
    }
    expect(assigned).toEqual([ra1, ra2])
  })))))

const stoppingNonHeadGroup = (path: string) => Effect.gen(function* () {
  const { journal, project: base, live } = yield* ready(path)
  const a = TaskKey.make('task:stop-a')
  const b = TaskKey.make('task:stop-b')
  const childA = TaskKey.make('task:stop-child-a')
  const childB = TaskKey.make('task:stop-child-b')
  const pa = yield* ownerInput(journal, { ...line(a), read: base.read, move: 'open', input: partition([childA], base, a) })
  const pb = yield* ownerInput(journal, { ...line(b), read: pa.state.read, move: 'open', input: partition([childB], pa.state, b) })
  let state = yield* queued(journal, pb.state, childA, live)
  state = yield* queued(journal, state, childB, live)
  state = (yield* startChild(journal, state, childA, live, 'Review')).state
  state = yield* groupReview(journal, state, childA, live, [
    { task: childA, findings: facts(state, childA) }, { task: childB, findings: facts(state, childB) },
  ])
  state = (yield* startChild(journal, state, a, live, 'Review')).state
  const head = state.tasks.get(a)?.phase
  if (head?._tag !== 'Reviewing' || head.assignment._tag !== 'Assigned') throw new Error('Missing group head')
  const token = head.assignment.queuedIn
  const actor = { _tag: 'Review' as const, session: live, ...line(a), queuedIn: token }
  const submitHttp = (input: unknown) => projectSubmission(journal, new Request('http://localhost/project/submissions', {
    method: 'POST', body: JSON.stringify(input),
  })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(actor) }))
  const asked = yield* ownerInput(journal, { ...line(b), read: state.read, move: 'drop', input: { why: 'B is no longer needed.' } })
  return { journal, state: asked.state, a, b, childA, childB, token, submitHttp }
})

test('a group review report that still names a stopping non-head member is refused with a stop confirmation notice', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { state, a, b, childA, childB, submitHttp } = yield* stoppingNonHeadGroup(path)
    expect(state.tasks.get(b)?.phase).toMatchObject({ _tag: 'Requested' })
    const refused = yield* submitHttp({
      ...line(a), read: state.read, move: 'review',
      input: { members: [{ task: a, findings: facts(state, a, childA + '.txt') }, { task: b, findings: facts(state, b, childB + '.txt') }] },
    })
    expect(refused.status).toBe(409)
    expect(JSON.stringify(yield* Effect.promise(() => refused.json()))).toContain('Confirm the stop')
  })))))

test('the group head’s review credential confirms a requested stop on a non-head member through projectSubmission', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, b, token, submitHttp } = yield* stoppingNonHeadGroup(path)
    const stopped = yield* submitHttp({
      ...line(b), read: state.read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } },
    })
    expect(stopped.status).toBe(200)
    const afterStop = yield* readOpenProject(journal)
    expect(afterStop.tasks.get(b)?.phase).toMatchObject({ _tag: 'Dropped', why: 'B is no longer needed.' })
  })))))

test('reporting the remaining head member after a non-head group member confirms stopped completes the head to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, state, a, b, childA, token, submitHttp } = yield* stoppingNonHeadGroup(path)
    const stopped = yield* submitHttp({
      ...line(b), read: state.read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } },
    })
    expect(stopped.status).toBe(200)
    const afterStop = yield* readOpenProject(journal)
    const rest = yield* submitHttp({
      ...line(a), read: afterStop.read, move: 'review',
      input: { members: [{ task: a, findings: facts(afterStop, a, childA + '.txt') }] },
    })
    expect(rest.status).toBe(200)
    const done = yield* readOpenProject(journal)
    expect(done.tasks.get(a)?.phase._tag).toBe('Done')
    expect(done.tasks.get(b)?.phase._tag).toBe('Dropped')
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))).toEqual(done)
  })))))
