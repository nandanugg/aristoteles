import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from './project.ts'
import { assignProposalReview } from './proposal.ts'
import { observeSession, readOpenProject } from './staff-session.ts'
import { sendTask } from './task.ts'
import { create, open, session, staff, staffInput, startFixtureSession, startSession, withJournal } from '../../src/store/project.probe.ts'
import { activateTasks, draftFor, reportSessionUsage, taskKey } from '../../src/store/task.probe.ts'
import { cliProposal, direction, evidence, majorRisk, minorRisk, settingsValue } from '../../src/store/proposal.probe.ts'
import { staffAuthorityOf } from '../../src/store/question.probe.ts'
import {
  ConcurrencyLimit, Direction, HostWait, Markdown, ProposalKey, Rationale, RelayedActKey,
  RetryLimit, StaffSessionKey, TaskKey, TokenCount, settings, staffedIn, type Of, type Project, type Risk,
} from '../schema/project.ts'

const asHost = (live: any) => <A, E, R>(eff: Effect.Effect<A, E, R>) => eff.pipe(
  Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: live } as const) }),
)
const relay = (journal: any, state: Project, live: any, key: string, move: any, words = 'The owner said so.') =>
  submit(journal, {
    read: state.read, line: 'Act', key: RelayedActKey.make(key), move: 'relay',
    input: { words: Markdown.make(words), move },
  }).pipe(asHost(live))

const started = (journal: any) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const active = yield* activateTasks(journal, opened.state)
  const state = yield* startFixtureSession(journal, active)
  const live = state.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected the live host session')
  return { state: state.state, live }
})

const proposeReviewed = (
  journal: any, project: Project, live: any, name: string, value: Of<typeof Direction>, risk: Risk,
) => Effect.gen(function* () {
  const key = ProposalKey.make('proposal:' + name)
  const line = { line: 'Proposal' as const, key }
  const drafted = yield* cliProposal(journal, project, { ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing proposal')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  const reviewed = yield* Effect.result(cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { findings: evidence('Holds'), risk },
  }, { _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn }))
  return { key, assigned: assigned.state, reviewed }
})

test('R15: a Minor standard edit is Accepted with no owner step; a Major lead change waits; a Minor stage removal is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* started(journal)
    const accepted = [...begin.state.proposals.values()].find((p) =>
      p.phase._tag === 'Accepted' && p.subject.value._tag === 'Direction')
    if (accepted?.subject.value._tag !== 'Direction') throw new Error('Missing accepted direction')
    const base = Schema.decodeUnknownSync(Direction)(accepted.subject.value)

    const minor = yield* proposeReviewed(journal, begin.state, begin.live, 'minor',
      Schema.decodeUnknownSync(Direction)({ ...base, standards: direction.standards }), minorRisk)
    expect(Result.isSuccess(minor.reviewed)).toBe(true)
    if (Result.isSuccess(minor.reviewed))
      expect(minor.reviewed.success.state.proposals.get(minor.key)?.phase).toMatchObject({ _tag: 'Accepted' })

    const major = yield* proposeReviewed(journal, begin.state, begin.live, 'major',
      Schema.decodeUnknownSync(Direction)({ ...base,
        summary: { lead: 'A different purpose entirely.', points: base.summary.points } }), majorRisk('The purpose changes.'))
    expect(Result.isSuccess(major.reviewed)).toBe(true)
    if (Result.isSuccess(major.reviewed))
      expect(major.reviewed.success.state.proposals.get(major.key)?.phase).toMatchObject({
        _tag: 'WaitingForOwner', review: { _tag: 'Reviewed', risk: { _tag: 'Major' } },
      })

    const removed = yield* proposeReviewed(journal, begin.state, begin.live, 'removed',
      Schema.decodeUnknownSync(Direction)({
        ...base, stages: base.stages.slice(0, 1),
        relations: base.relations.filter((relation) => relation.from === base.stages[0]!.name && relation.to === base.stages[0]!.name),
      }), minorRisk)
    expect(Result.isFailure(removed.reviewed)).toBe(true)
    if (Result.isFailure(removed.reviewed)) {
      expect(removed.reviewed.failure.code).toBe('InvalidInput')
      expect(String(removed.reviewed.failure.why)).toContain('Judge this change Major')
      expect(removed.assigned.proposals.get(removed.key)?.phase._tag).toBe('Reviewing')
    }
  })))), 30_000)

test('R16: a relayed Remove ends a waiting proposal Removed and records the owner words', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* started(journal)
    const accepted = [...begin.state.proposals.values()].find((p) =>
      p.phase._tag === 'Accepted' && p.subject.value._tag === 'Direction')
    if (accepted?.subject.value._tag !== 'Direction') throw new Error('Missing accepted direction')
    const base = Schema.decodeUnknownSync(Direction)(accepted.subject.value)
    const value = Schema.decodeUnknownSync(Direction)({ ...base,
      summary: { lead: 'Another purpose.', points: base.summary.points } })
    const key = ProposalKey.make('proposal:remove')
    const line = { line: 'Proposal' as const, key }
    const drafted = yield* cliProposal(journal, begin.state, { ...line, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } })
    const proposal = submitted.state.proposals.get(key)!
    const assigned = yield* assignProposalReview(journal, proposal, begin.live, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { findings: evidence('Holds'), risk: majorRisk('The purpose changes.') } },
    { _tag: 'Review', session: begin.live, ...line, queuedIn: proposal.changedIn })
    expect(reviewed.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const committed = yield* relay(journal, reviewed.state, begin.live, 'act:remove',
      { _tag: 'Remove', proposal: key, why: Rationale.make('Not now.') }, 'Remove that proposal.')
    expect(committed.state.proposals.get(key)?.phase._tag).toBe('Removed')
    const act = committed.state.acts.get(RelayedActKey.make('act:remove'))
    expect(String(act?.words)).toBe('Remove that proposal.')
    expect(act?.move).toMatchObject({ _tag: 'Remove', proposal: key, why: Rationale.make('Not now.') })
  })))), 30_000)

test('R17: a relayed Start during onboarding accepts and activates, then the host sends a task with no page click', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const liveState = yield* startFixtureSession(journal, opened.state)
    const live = liveState.state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing live onboarding host')
    const key = ProposalKey.make('proposal:start-direction')
    const line = { line: 'Proposal' as const, key }
    const drafted = yield* cliProposal(journal, liveState.state, { ...line, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: direction } })
    const startedAct = yield* relay(journal, submitted.state, live, 'act:start', { _tag: 'Start' }, 'Accept and activate.')
    expect(startedAct.following.map((event) => [event.line, event.move])).toEqual([['Proposal', 'accept'], ['Project', 'next']])
    expect(startedAct.state.proposals.get(key)?.phase._tag).toBe('Accepted')
    expect(startedAct.state.phase._tag).toBe('Activating')
    expect(String(startedAct.state.acts.get(RelayedActKey.make('act:start'))?.words)).toBe('Accept and activate.')
    // The host finishes activation and sends work without a page click.
    const ended = yield* observeSession(journal, startedAct.state, session.key, 'Ended')
    const hostKey = StaffSessionKey.make('session:' + '2'.repeat(32))
    const liveStarted = yield* startSession(journal, ended.state, {
      key: hostKey, staff: staff.key, address: session.address, staffedIn: staffedIn(ended.state),
    })
    expect(liveStarted.state.phase._tag).toBe('Started')
    const hostLive = liveStarted.state.sessions.get(hostKey)
    if (hostLive?._tag !== 'Live') throw new Error('Missing started host session')
    const { key: _taskKey, ...task } = draftFor(liveStarted.state, taskKey)
    const sent = yield* sendTask(journal, taskKey, liveStarted.state.read, task).pipe(asHost(hostLive))
    expect(sent.event).toMatchObject({ line: 'Task', move: 'open' })
    expect(sent.state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
  })))), 30_000)

test('R17: a relayed Start outside onboarding is refused', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* started(journal)
    const refused = yield* Effect.result(relay(journal, begin.state, begin.live, 'act:start', { _tag: 'Start' }))
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) expect(refused.failure.code).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(begin.state.read)).toEqual([])
  })))), 30_000)

test('W5c 4: the relayed Settings act refuses an unchanged value and Settings decoding validates its fields', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* started(journal)
    const refused = yield* Effect.result(relay(journal, begin.state, begin.live, 'act:settings-same',
      { _tag: 'Settings', retryLimit: RetryLimit.make(1), hostWait: HostWait.make(10), why: Rationale.make('No change.') }))
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) {
      expect(refused.failure.code).toBe('InvalidInput')
      expect(String(refused.failure.why)).toBe('Change at least one setting.')
    }
    expect(yield* journal.eventsAfter(begin.state.read)).toEqual([])
    const decode = Schema.decodeUnknownResult(settings)
    expect(decode({ _tag: 'Settings', retryLimit: 2, hostWait: 5 })._tag).toBe('Success')
    expect(decode({ _tag: 'Settings', retryLimit: -1, hostWait: 5 })._tag).toBe('Failure')
    expect(decode({ _tag: 'Settings', retryLimit: 2, hostWait: 0 })._tag).toBe('Failure')
    expect(decode({ _tag: 'Settings', retryLimit: 2, hostWait: 1.5 })._tag).toBe('Failure')
  })))), 30_000)


test('R19: a relayed AddBudget reuses the task addBudget input and resumes a Budget-raised run', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const begin = yield* started(journal)
    const runKey = TaskKey.make('task:run-proof')
    const { key: _key, ...baseDraft } = draftFor(begin.state, runKey)
    const draft = {
      ...baseDraft,
      run: { _tag: 'Run' as const, basis: { _tag: 'None' as const },
        budget: { tokens: { _tag: 'Limited' as const, max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' as const } },
        concurrency: ConcurrencyLimit.make(1) },
    }
    const sent = yield* sendTask(journal, runKey, begin.state.read, draft).pipe(asHost(begin.live))
    expect(sent.state.tasks.get(runKey)?.phase._tag).toBe('Sent')
    const picked = yield* staffInput(journal, {
      read: sent.state.read, line: 'Task', key: runKey, move: 'next', input: {},
    })
    expect(picked.state.tasks.get(runKey)?.phase._tag).toBe('Working')
    yield* reportSessionUsage(journal, TokenCount.make(5))
    const requested = yield* readOpenProject(journal)
    expect(requested.tasks.get(runKey)?.phase._tag).toBe('Requested')
    const ended = yield* observeSession(journal, requested, session.key, 'Ended')
    const raised = yield* readOpenProject(journal)
    expect(raised.tasks.get(runKey)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Budget' } })
    const nextHostKey = StaffSessionKey.make('session:' + '3'.repeat(32))
    const restarted = yield* startSession(journal, ended.state, {
      key: nextHostKey, staff: staff.key, address: session.address, staffedIn: staffedIn(ended.state),
    })
    const nextLive = restarted.state.sessions.get(nextHostKey)
    if (nextLive?._tag !== 'Live') throw new Error('Missing replacement host session')
    const committed = yield* relay(journal, restarted.state, nextLive, 'act:add-budget', {
      _tag: 'AddBudget', task: runKey,
      value: { tokens: { _tag: 'Limited', max: TokenCount.make(20) }, minutes: { _tag: 'Unlimited' } },
    }, 'Raise the run budget.')
    expect(committed.state.tasks.get(runKey)?.phase._tag).toBe('Sent')
    expect(committed.state.acts.get(RelayedActKey.make('act:add-budget'))?.move._tag).toBe('AddBudget')
    expect(committed.following.map((event) => [event.line, event.move])).toEqual([['Task', 'addBudget']])
  })))), 30_000)


test('W5c 4: a relayed Remove discards a staff Settings draft during onboarding with the owner words', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const liveState = yield* startFixtureSession(journal, opened.state)
    const live = liveState.state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing live onboarding host')
    const key = ProposalKey.make('proposal:settings-staff-draft')
    const line = { line: 'Proposal' as const, key }
    yield* cliProposal(journal, liveState.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(2, 5),
    } }, staffAuthorityOf(session))
    const drafted = yield* readOpenProject(journal)
    expect(drafted.proposals.get(key)?.phase._tag).toBe('Drafting')
    const committed = yield* relay(journal, drafted, live, 'act:remove-draft',
      { _tag: 'Remove', proposal: key, why: Rationale.make('Discard the settings draft.') }, 'Remove the settings draft.')
    expect(committed.state.proposals.get(key)?.phase._tag).toBe('Removed')
    expect(committed.state.acts.get(RelayedActKey.make('act:remove-draft'))?.move).toMatchObject({
      _tag: 'Remove', proposal: key, why: Rationale.make('Discard the settings draft.'),
    })
  })))), 30_000)
