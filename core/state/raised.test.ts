import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectSubmission } from '../../adapters/web/project.ts'
import { Authority, submit } from '../actions/project.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import { readOpenProject, startChild } from '../actions/staff-session.ts'
import {
  Brief, Direction, Markdown, Name, ProposalKey, Rationale, RelayedActKey, Staff, StaffSessionKey, StoredEvent, Summary,
  TaskKey, Words, boundHostSession, relayedMove, staffedIn, takeAsIsEligibility,
  type Of, type Project, type RaiseReason,
} from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import {
  create, open, ownerInput, role, session, staff, staffInput, startSession, subscription, withJournal,
} from '../../src/store/project.probe.ts'
import { ownerAuthority } from '../../src/store/question.probe.ts'
import { acceptStaffing, cliProposal, evidence, majorRisk, settingsValue } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, commandOutcomes, draftFor, promptDirection, reportReview, resultInput, send,
  taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'
import { fold } from './project.ts'

const makerRole = role('maker')
const maker = Schema.decodeUnknownSync(Staff)({
  _tag: 'Staff', key: 'staff:maker', name: 'Maker', roles: [makerRole.key], subagents: { _tag: 'None' },
  model: 'test-model', launch: 'agent', brief: { _tag: 'None' }, why: 'Do the part.', subscription: subscription.key,
  checks: [{ _tag: 'Started' }],
})
const makerSession = StaffSessionKey.make('session:' + '2'.repeat(32))
const parentKey = TaskKey.make('task:sample')
const rootKey = TaskKey.make('task:root')
const first = TaskKey.make('task:first')
const second = TaskKey.make('task:second')
const partAct = RelayedActKey.make('act:part')
const rootAct = RelayedActKey.make('act:root')
const why = (text: string) => Rationale.make(text)
const part = (key: Of<typeof TaskKey>) => ({
  task: key, name: Name.make(String(key)),
  summary: Summary.make({ lead: Words.make('Do the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do the part.'),
  stage: 'maker', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, order: { _tag: 'Independent' as const }, why: why('This fits one attempt.'),
})
const partition = {
  why: why('Two sections, one part each.'), reviewFit: why('One review.'),
  parts: [part(first), part(second)] as const,
}
const refusalCode = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : undefined
const raised = (project: Project, key: Of<typeof TaskKey>) => project.tasks.get(key)?.phase._tag === 'Raised'
const dropOf = (events: readonly Of<typeof StoredEvent>[], key: Of<typeof TaskKey>) =>
  events.find((event): event is Extract<Of<typeof StoredEvent>, { line: 'Task' }> =>
    event.line === 'Task' && event.key === key && event.from === 'Raised' && event.move === 'drop')
const binding = (project: Project) => {
  const current = boundHostSession(project)
  if (!current) throw new Error('Expected the bound host session')
  return current
}

const activeProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal, [makerRole])
  const staffed = yield* acceptStaffing(journal, opened.state, {
    staff: new Map([[staff.key, staff], [maker.key, maker]]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  return yield* activateTasks(journal, staffed)
})
const makerLive = (journal: Journal, project: Project) => Effect.gen(function* () {
  const started = yield* startSession(journal, project, {
    key: makerSession, staff: maker.key, address: session.address, staffedIn: staffedIn(project),
  })
  const live = started.state.sessions.get(makerSession)
  if (live?._tag !== 'Live') throw new Error('Expected the maker session to be live')
  return { state: started.state, live }
})
const openParts = (journal: Journal, project: Project) => Effect.gen(function* () {
  const { key: draftKey, ...draft } = draftFor(project, parentKey, makerRole)
  return (yield* ownerInput(journal, {
    read: project.read, line: 'Task', key: draftKey, move: 'open',
    input: { _tag: 'Partition', ...draft, partition },
  })).state
})
const raisedPart = (journal: Journal, project: Project) => Effect.gen(function* () {
  const opened = yield* openParts(journal, project)
  const makerNow = yield* makerLive(journal, opened)
  const state = (yield* staffInput(journal, {
    read: makerNow.state.read, line: 'Task', key: first, move: 'tooBig',
    input: { reason: 'TooBig', why: why('One part cannot cover both sections.') },
  }, makerNow.live)).state
  if (!raised(state, first)) throw new Error('Expected the raised part')
  return { state, maker: makerNow.live }
})
const raisedRoot = (journal: Journal, project: Project) => Effect.gen(function* () {
  const sent = yield* send(journal, project.read, rootKey)
  const state = (yield* staffInput(journal, {
    read: sent.state.read, line: 'Task', key: rootKey, move: 'tooBig',
    input: { reason: 'TooBig', why: why('The root covers too much.') },
  }, binding(sent.state))).state
  if (!raised(state, rootKey)) throw new Error('Expected the raised root')
  return state
})
const relayDrop = (
  journal: Journal, project: Project,
  key: Of<typeof RelayedActKey>, task: Of<typeof TaskKey>, words: string,
) => submit(journal, {
  read: project.read, line: 'Act', key, move: 'relay',
  input: {
    words: Markdown.make(words),
    move: { _tag: 'Drop', task, why: why('The owner stopped it.'), found: { _tag: 'None' } },
  },
}).pipe(Effect.provideService(Authority, {
  actor: Effect.succeed({ _tag: 'Host' as const, session: binding(project) }),
}))

test('a host’s relayed Drop on a Raised part whose sender is another staff member drops the part as Human in one transaction', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    const relayed = yield* relayDrop(journal, state, partAct, first, 'Stop this part; it is too big.')
    expect(relayed.event).toMatchObject({ line: 'Act', key: partAct, move: 'relay', actor: { _tag: 'Session', key: binding(state).key } })
    const act = relayed.state.acts.get(partAct)
    if (act?.phase._tag !== 'Applied') throw new Error('Expected an applied act')
    expect(String(act.words)).toBe('Stop this part; it is too big.')
    expect(relayed.state.tasks.get(first)?.phase._tag).toBe('Dropped')
    const event = dropOf(relayed.following, first)
    if (!event) throw new Error('Expected the following drop event')
    expect(event.actor).toEqual({ _tag: 'Human' })
    expect(Number(act.phase.in)).toBe(event.number)
    expect(relayedMove(relayed.state, event.number, 'Drop')?.key).toBe(partAct)

    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(first)?.phase._tag).toBe('Dropped')
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(partAct)
  }))),
))

test('a host’s relayed Drop on a Raised root task drops the root as Human in one transaction', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* raisedRoot(journal, yield* activeProject(journal))
    const relayed = yield* relayDrop(journal, state, rootAct, rootKey, 'Stop the whole task.')
    expect(relayed.event).toMatchObject({ line: 'Act', key: rootAct, move: 'relay', actor: { _tag: 'Session', key: binding(state).key } })
    const act = relayed.state.acts.get(rootAct)
    if (act?.phase._tag !== 'Applied') throw new Error('Expected an applied act')
    expect(String(act.words)).toBe('Stop the whole task.')
    expect(relayed.state.tasks.get(rootKey)?.phase._tag).toBe('Dropped')
    const event = dropOf(relayed.following, rootKey)
    if (!event) throw new Error('Expected the following drop event')
    expect(event.actor).toEqual({ _tag: 'Human' })
    expect(Number(act.phase.in)).toBe(event.number)
    expect(relayedMove(relayed.state, event.number, 'Drop')?.key).toBe(rootAct)

    const after = yield* readOpenProject(journal)
    expect(after.tasks.get(rootKey)?.phase._tag).toBe('Dropped')
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(rootAct)
  }))),
))

test('an unrelayed Task.drop by the owner on a Raised part whose sender is a staff member is refused WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    const byOwner = yield* Effect.result(ownerInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('Drop it.'), found: { _tag: 'None' } },
    }))
    expect(refusalCode(byOwner)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('an unrelayed Task.drop by the bound host session on a Raised part whose sender is another staff member is refused WrongActor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state } = yield* raisedPart(journal, yield* activeProject(journal))
    const byHost = yield* Effect.result(staffInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('Drop it.'), found: { _tag: 'None' } },
    }, binding(state)))
    expect(refusalCode(byHost)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('a Raised part’s own sender staff session drops the part directly with that session as actor', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, maker } = yield* raisedPart(journal, yield* activeProject(journal))
    const dropped = yield* staffInput(journal, {
      read: state.read, line: 'Task', key: first, move: 'drop',
      input: { why: why('The sender stops it.'), found: { _tag: 'None' } },
    }, maker)
    expect(dropped.state.tasks.get(first)?.phase._tag).toBe('Dropped')
    const event = dropOf([dropped.event], first)
    if (!event) throw new Error('Expected the direct drop event')
    expect(event.actor).toEqual({ _tag: 'Session', key: makerSession })
  }))),
))

const fixProposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const fixWhy = Rationale.make('The review evidence identifies the cause.')
const fixDirection = (revision: number) => Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({
    ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision ' + revision) })),
  })),
})
const raiseAfterReview = (journal: Journal, project: Project) => Effect.gen(function* () {
  const task = project.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  return (yield* reportReview(journal, assigned, 'Breaks')).state
})
const assessFix = (journal: Journal, read: Project['read'], missed: 'Staff' | 'Guidance' | 'MovingArtifact') =>
  staffInput(journal, { ...taskLine, move: 'assess', read, input: { missed, why: fixWhy } })
const reviewMajorFix = (journal: Journal, project: Project) => Effect.gen(function* () {
  const draft = project.proposals.get(fixProposalLine.key)
  const live = project.sessions.get(session.key)
  if (!draft || live?._tag !== 'Live') throw new Error('Missing fix review duty')
  const { state } = yield* assignProposalReview(journal, draft, live, project.read)
  return (yield* cliProposal(journal, state, {
    ...fixProposalLine, move: 'review',
    input: { findings: evidence('Holds', draft.subject.value._tag), risk: majorRisk('The change is Major.') },
  }, { _tag: 'Review', session: live, ...fixProposalLine, queuedIn: draft.changedIn })).state
})
const waitingGuidanceFix = (journal: Journal) => Effect.gen(function* () {
  const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
  const raised = yield* raiseAfterReview(journal, working)
  const { state: assessed } = yield* assessFix(journal, raised.read, 'Guidance')
  const { state: submitted } = yield* cliProposal(journal, assessed, {
    ...fixProposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
  }, byPipeline)
  return yield* reviewMajorFix(journal, submitted)
})
const returnedGuidanceFix = (journal: Journal) => Effect.gen(function* () {
  const reviewed = yield* waitingGuidanceFix(journal)
  return (yield* cliProposal(journal, reviewed, { ...fixProposalLine, move: 'sendBack', input: { why: fixWhy } })).state
})

test('an interrupted companion fix withdrawal rolls back task drop atomically', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const reviewed = yield* waitingGuidanceFix(journal)
    yield* Effect.sync(() => {
      const db = new Database(join(path, 'journal.db'))
      try {
        db.exec(`CREATE TRIGGER fail_withdrawal BEFORE INSERT ON project_event WHEN NEW.number = ${reviewed.read + 2}
          BEGIN SELECT RAISE(ABORT, 'test interrupted append'); END`)
      } finally { db.close() }
    })
    const result = yield* Effect.result(ownerInput(journal, {
      ...taskLine, move: 'drop', read: reviewed.read,
      input: { why: fixWhy, found: { _tag: 'Partly', evidence: [artifactQuote] } },
    }))
    expect(refusalCode(result)).toBe('Unavailable')
    expect(yield* journal.eventsAfter(reviewed.read)).toEqual([])
  })))))

test('dropping a raised task withdraws its pending fix proposal in one transaction', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const reviewed = yield* waitingGuidanceFix(journal)
    const dropped = yield* ownerInput(journal, {
      ...taskLine, move: 'drop', read: reviewed.read,
      input: { why: fixWhy, found: { _tag: 'Partly', evidence: [artifactQuote] } },
    })
    expect(dropped.following.map(({ move }) => move)).toEqual(['remove'])
    expect(dropped.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Dropped', why: fixWhy, observed: { _tag: 'Present' } })
    expect(dropped.state.proposals.get(fixProposalLine.key)?.phase).toEqual({ _tag: 'Removed' })
  })))))

test('HTTP takeAsIs refuses a Raised task with no retained result with status 409', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const state = (yield* staffInput(journal, {
      ...taskLine, move: 'raise', read: working.read,
      input: { attempt: 1, reason: 'WrongTask', evidence: [artifactQuote] },
    })).state
    const request = new Request('http://localhost/api/project/submissions', {
      method: 'POST',
      body: JSON.stringify({ ...taskLine, move: 'takeAsIs', read: state.read, input: { why: fixWhy } }),
    })
    const response = yield* projectSubmission(journal, request).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }),
    )
    expect(response.status).toBe(409)
    const events = yield* journal.eventsAfter(state.read)
    expect(events).toHaveLength(0)
    const current = Result.getOrThrow(fold(events, state, journalGuidance(journal).snapshot()))
    expect(current?.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', retained: { _tag: 'NoResult' } })
  })))))

test('HTTP takeAsIs marks a Raised task with a retained result Done with status 200', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const state = yield* raiseAfterReview(journal, working)
    const request = new Request('http://localhost/api/project/submissions', {
      method: 'POST',
      body: JSON.stringify({ ...taskLine, move: 'takeAsIs', read: state.read, input: { why: fixWhy } }),
    })
    const response = yield* projectSubmission(journal, request).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }),
    )
    expect(response.status).toBe(200)
    const events = yield* journal.eventsAfter(state.read)
    expect(events).toHaveLength(1)
    const current = Result.getOrThrow(fold(events, state, journalGuidance(journal).snapshot()))
    expect(current?.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Done', accepted: { _tag: 'Owner', why: fixWhy }, result: { answer: 'Result' },
    })
  })))))

test('takeAsIsEligibility allows retained results for eligible work or budget causes', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const phase = raised.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Raised' || phase.cause._tag !== 'Work') throw new Error('Expected raised work evidence')
    const allowed: readonly Of<typeof RaiseReason>[] = ['Tries', 'Misses', 'NoRule', 'ContractWrong']
    for (const reason of allowed) {
      const cause = { _tag: 'Work' as const, reason, evidence: phase.cause.evidence }
      expect(takeAsIsEligibility({ ...phase, cause })).toBe('Allowed')
    }
    expect(takeAsIsEligibility({
      ...phase, cause: { _tag: 'Budget' as const, why: Rationale.make('The run spent its budget.') },
    })).toBe('Allowed')
  })))))

test('takeAsIsEligibility refuses TooBig or WrongTask even with a retained result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const phase = raised.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Raised' || phase.cause._tag !== 'Work') throw new Error('Expected raised work evidence')
    const refused: readonly Of<typeof RaiseReason>[] = ['TooBig', 'WrongTask']
    for (const reason of refused) {
      const cause = { _tag: 'Work' as const, reason, evidence: phase.cause.evidence }
      expect(takeAsIsEligibility({ ...phase, cause })).toBe('WrongMove')
    }
  })))))

test('takeAsIsEligibility refuses any work raise with NoResult', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const phase = raised.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Raised' || phase.cause._tag !== 'Work') throw new Error('Expected raised work evidence')
    const reasons: readonly Of<typeof RaiseReason>[] = ['Tries', 'Misses', 'NoRule', 'ContractWrong', 'TooBig', 'WrongTask']
    for (const reason of reasons) {
      const cause = { _tag: 'Work' as const, reason, evidence: phase.cause.evidence }
      expect(takeAsIsEligibility({ ...phase, cause, retained: { _tag: 'NoResult' } })).toBe('WrongMove')
    }
  })))))

test('reassessing a raised task as MovingArtifact withdraws its pending returned fix', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const returned = yield* returnedGuidanceFix(journal)
    const reassessed = yield* assessFix(journal, returned.read, 'MovingArtifact')
    expect(reassessed.following.map(({ move }) => move)).toEqual(['remove'])
    expect(reassessed.state.proposals.get(fixProposalLine.key)?.phase._tag).toBe('Removed')
    expect(reassessed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', fix: { _tag: 'Assessed', assessment: { missed: 'MovingArtifact', why: fixWhy } },
    })
  })))))

test('the owner may takeAsIs a raised task after a MovingArtifact reassessment', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const returned = yield* returnedGuidanceFix(journal)
    const reassessed = yield* assessFix(journal, returned.read, 'MovingArtifact')
    const accepted = yield* ownerInput(journal, {
      ...taskLine, move: 'takeAsIs', read: reassessed.state.read, input: { why: fixWhy },
    })
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner', why: fixWhy } })
  })))))
