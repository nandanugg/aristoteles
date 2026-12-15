import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { observeSession, readOpenProject, startChild } from '../actions/staff-session.ts'
import { journalGuidance } from '../services/project.ts'
import { Authority, commitProjectMove, submit } from '../actions/project.ts'
import { recordTaskCommands, sendTask } from '../actions/task.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import {
  ActMove, AttemptNumber, Direction, Found, FoundField, Brief, HostWait, Markdown, ModelName, Name, ProposalKey, QuestionKey, Rationale, ReadPosition, Summary,
  ProposalValue, RelayedActKey, RetryLimit, projectStaffing, responsibilityOf, roleOf, RoleKey, ShortAnswer, StaffingPlan, TaskKey, Words, actLine, boundHostSession,
  ConcurrencyLimit, StaffSessionKey, TokenCount, moveProblem, relayedMove, settingsOf, settingsVersion, staffedIn, unsettledAttempt,
  type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { relayingHostSession } from './act.ts'
import { fold } from './project.ts'
import { ordinaryMove } from './required-following.ts'
import { create, host, open, ownerInput, session, staff, staffInput, startFixtureSession, startSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk, settingsValue } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, draftFor, promptDirection, reportSessionUsage, reportReview, resultInput, send,
  taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'
import { cliQuestion, ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { projectActCommand } from '../../adapters/cli/commands/project.ts'
import { projectTaskWords, relayedActWords, sessionUpdateWords } from '../../adapters/words/project.ts'
import { projectEvents, projectSnapshot } from '../../adapters/web/project.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { actCardWords } from '../../adapters/words/project.ts'
import { acceptedDirections } from '../derived/project/next-step.ts'
import { sessionUpdates } from '../derived/project/session-read.ts'

const actKey = (name: string) => RelayedActKey.make('act:' + name)
const why = (text: string) => Rationale.make(text)
const words = (text: string) => Markdown.make(text)
const proposalKey = ProposalKey.make('proposal:act-fix')
const task2 = TaskKey.make('task:second')
const proposalLine = { line: 'Proposal', key: proposalKey } as const
const byPipeline = { _tag: 'Staff', session } as const
const binding = (project: Project) => {
  const current = boundHostSession(project)
  if (!current) throw new Error('Expected the bound host session')
  return current
}
const hostIn = (journal: Journal, project: Project, input: unknown) => submit(journal, input).pipe(
  Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: binding(project) } as const) }),
)
const relay = (
  journal: Journal, project: Project, key: Of<typeof RelayedActKey>, move: Of<typeof ActMove>,
  options: { readonly text?: string; readonly read?: Of<typeof ReadPosition> } = {},
) => hostIn(journal, project, { read: options.read ?? project.read, line: 'Act', key, move: 'relay',
  input: { words: words(options.text ?? 'The owner said so.'), move } })
const foundNow = Schema.decodeUnknownSync(FoundField)({ _tag: 'NotStarted', evidence: [artifactQuote] })
const partitionFor = (name: string) => ({ why: why('One part per section.'), reviewFit: why('One review.'), parts: [
  { task: TaskKey.make('task:' + name + '-a'), name: Name.make('Part A'), summary: Summary.make({ lead: Words.make('Do part A.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do part A.'),
    stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'), order: { _tag: 'Independent' as const }, why: why('This fits one attempt.'), labels: [], artifact: { _tag: 'None' as const } },
  { task: TaskKey.make('task:' + name + '-b'), name: Name.make('Part B'), summary: Summary.make({ lead: Words.make('Do part B.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do part B.'),
    stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'), order: { _tag: 'Independent' as const }, why: why('This fits one attempt.'), labels: [], artifact: { _tag: 'None' as const } },
] as const })
const dropMove = (found: Of<typeof FoundField> = { _tag: 'None' }) =>
  ({ _tag: 'Drop', task: taskKey, why: why('Stop.'), found } as const)
const code = (result: Result.Result<unknown, { readonly code: string }>) =>
  Result.isFailure(result) ? result.failure.code : 'Committed'

const raiseAfterReview = (journal: Journal, project: Project, key: Of<typeof TaskKey> = taskKey, holds: 'Holds' | 'Breaks' = 'Breaks') =>
  Effect.gen(function* () {
    const task = project.tasks.get(key)
    if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
    const line = { line: 'Task', key } as const
    const reported = yield* staffInput(journal, { ...resultInput(project.read, 7, task.phase.attempt.number), ...line })
    const queued = yield* recordTaskCommands(journal, key, reported.state.read, [])
    const assigned = yield* startChild(journal, queued.state, key, session, 'Review')
    return (yield* reportReview(journal, assigned.state, holds, line)).state
  })
const assess = (journal: Journal, project: Project, missed: 'Staff' | 'Guidance' | 'MovingArtifact', key = taskKey) =>
  staffInput(journal, { ...taskLine, key, move: 'assess', read: project.read, input: { missed, why: why('The cause.') } })

// A project with task:sample Working and the bound host live.
const working = (journal: Journal) => toWorking(journal, promptDirection, settingsValue(0))

test('a direct relay applies the owner’s move and links the act to it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const move = { _tag: 'TakeAsIs', task: taskKey, why: why('The report is enough.') } as const
    const committed = yield* relay(journal, state, actKey('take'), move, { text: 'Take it as is.' })
    expect(committed.event).toMatchObject({ line: 'Act', key: actKey('take'), actor: { _tag: 'Session' }, from: null })
    expect(committed.following.map(({ line, move, actor }) => [line, move, actor._tag])).toEqual([['Task', 'takeAsIs', 'Human']])
    expect(committed.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner' } })
    expect(committed.state.acts.get(actKey('take'))).toMatchObject({
      move, words: 'Take it as is.', relayedBy: binding(state).key,
      askedIn: committed.event.number, phase: { _tag: 'Applied', in: committed.following[0]!.number },
    })
    expect(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot())).toEqual(Result.succeed(committed.state))
  }))),
))

test('a relayed Start accepts every waiting onboarding draft and advances onboarding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const liveState = yield* startFixtureSession(journal, opened.state)
    const live = liveState.state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing live onboarding host')
    const key = ProposalKey.make('proposal:start-direction')
    const line = { line: 'Proposal', key } as const
    const drafted = yield* cliProposal(journal, liveState.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: direction } })
    expect(submitted.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const committed = yield* submit(journal, { read: submitted.state.read, line: 'Act', key: actKey('start'),
      move: 'relay', input: { words: words('Accept and activate.'), move: { _tag: 'Start' } } }).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))
    expect(committed.following.map(({ line: eventLine, move }) => [eventLine, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'next'],
    ])
    expect(committed.state.proposals.get(key)?.phase._tag).toBe('Accepted')
    expect(committed.state.phase._tag).toBe('Activating')
    expect(committed.state.acts.get(actKey('start'))).toMatchObject({
      move: { _tag: 'Start' }, phase: { _tag: 'Applied', in: committed.following[1]!.number },
    })
    yield* folded(journal, committed.state)
  }))),
))

test('a relayed SendBack during onboarding returns a waiting direction to Drafting with Owner feedback', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const liveState = yield* startFixtureSession(journal, opened.state)
    const live = liveState.state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Missing live onboarding host')
    const key = ProposalKey.make('proposal:onboarding-sendback-direction')
    const line = { line: 'Proposal', key } as const
    const drafted = yield* cliProposal(journal, liveState.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: direction } })
    const reason = why('Say less about the tests.')
    const move = { _tag: 'SendBack' as const, proposal: key, why: reason }
    const committed = yield* submit(journal, { read: submitted.state.read, line: 'Act', key: actKey('onboarding-sendback'),
      move: 'relay', input: { words: words('The owner asked for less about the tests.'), move } }).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))
    expect(committed.event).toMatchObject({ line: 'Act', move: 'relay', key: actKey('onboarding-sendback') })
    expect(committed.following.map(({ line: eventLine, move: eventMove }) => [eventLine, eventMove])).toEqual([
      ['Proposal', 'sendBack'],
    ])
    expect(committed.state.phase._tag).toBe('Onboarding')
    expect(committed.state.acts.get(actKey('onboarding-sendback'))).toMatchObject({
      move, phase: { _tag: 'Applied', in: committed.following[0]!.number },
    })
    expect(committed.state.proposals.get(key)).toMatchObject({
      key, phase: { _tag: 'Drafting', feedback: { _tag: 'Owner', why: reason } },
    })
    yield* folded(journal, committed.state)
  }))),
))

test('a relayed Settings act opens and accepts the settings change at once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const move = { _tag: 'Settings' as const, retryLimit: RetryLimit.make(2), hostWait: HostWait.make(5),
      why: why('Reviews need a second try.') }
    const committed = yield* relay(journal, state, actKey('settings'), move,
      { text: 'Set retries to two and host wait to five minutes.' })
    expect(committed.following.map(({ line, move: name }) => [line, name])).toEqual([
      ['Proposal', 'open'], ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    expect(committed.state.acts.get(actKey('settings'))).toMatchObject({
      move, phase: { _tag: 'Applied', in: committed.following[1]!.number },
    })
    expect(settingsVersion(committed.state, journalGuidance(journal).snapshot())).toMatchObject({
      number: 2, value: { _tag: 'Settings', retryLimit: 2, hostWait: 5 },
    })
    expect(settingsOf(committed.state, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 2, hostWait: 5 })
    const proposalKey = committed.following[0]?.line === 'Proposal' ? committed.following[0].key : undefined
    expect(proposalKey).toBeDefined()
    expect(proposalKey && committed.state.proposals.get(proposalKey)?.phase._tag).toBe('Accepted')
  }))),
))

test('after onboarding the host changes a setting by relay and a staff model by staffing proposal', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state)
    const started = (yield* startFixtureSession(journal, active)).state
    expect(started.phase._tag).toBe('Started')

    // The host relays the owner's Settings act; it opens and accepts the draft at once.
    const settingsMove = { _tag: 'Settings' as const, retryLimit: RetryLimit.make(2), hostWait: HostWait.make(5),
      why: why('Reviews need a second try.') }
    const settingsChanged = yield* relay(journal, started, actKey('started-settings'), settingsMove)
    expect(settingsChanged.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'open'], ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    expect(settingsOf(settingsChanged.state, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 2, hostWait: 5 })
    expect(settingsVersion(settingsChanged.state, journalGuidance(journal).snapshot())).toMatchObject({
      value: { _tag: 'Settings', retryLimit: 2, hostWait: 5 },
    })

    // The host submits a Staffing proposal with a changed staff model; the owner accepts it.
    const plan = projectStaffing(settingsChanged.state)
    if (!plan) throw new Error('Expected accepted staffing')
    const changedStaff = new Map([...plan.staff].map(([key, member]) => [key,
      { ...member, model: ModelName.make('stronger') }]))
    const encoded = Schema.encodeSync(StaffingPlan)({ staff: changedStaff, subscriptions: plan.subscriptions })
    const value: ProposalValue = { _tag: 'Staffing', ...Schema.decodeUnknownSync(StaffingPlan)(encoded) }
    const key = ProposalKey.make('proposal:started-staffing')
    const line = { line: 'Proposal', key } as const
    const hostLive = binding(settingsChanged.state)
    const asHost = { _tag: 'Host' as const, session: hostLive } as const
    const wire = Schema.encodeSync(ProposalValue)(value)
    const opened = yield* cliProposal(journal, settingsChanged.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: wire } }, asHost)
    const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit',
      input: { value: wire } }, asHost)
    const draft = submitted.state.proposals.get(key)
    if (!draft) throw new Error('Missing staffing proposal')
    expect(draft.phase._tag).toBe('Reviewing')
    const live = binding(submitted.state)
    const assigned = yield* assignProposalReview(journal, draft, live, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { findings: evidence('Holds', 'Staffing'), risk: majorRisk('The staff model changes.') } },
    { _tag: 'Review', session: live, ...line, queuedIn: draft.changedIn })
    expect(reviewed.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* relay(journal, reviewed.state, actKey('started-staffing'), { _tag: 'Accept', proposal: key })
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    expect(accepted.state.acts.get(actKey('started-staffing'))).toMatchObject({
      phase: { _tag: 'Applied', in: accepted.following[0]?.number },
    })
    const changed = projectStaffing(accepted.state)
    expect([...changed?.staff.values() ?? []].map((member) => String(member.model))).toContain('stronger')
    yield* folded(journal, accepted.state)
  }))),
))

test('a relayed question answer addresses the owner’s question', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const questionKey = QuestionKey.make('question:relayed')
    const asked = yield* cliQuestion(journal, staffAuthorityOf(binding(state)), 'question', 'owner', state.read,
      Bun.YAML.stringify({ key: questionKey, text: 'Which report?', expects: { _tag: 'ShortAnswer' }, owner: { _tag: 'Project' } }))
    const move = { _tag: 'Answer', owner: { _tag: 'Project' }, key: questionKey,
      answer: { _tag: 'ShortAnswer', text: ShortAnswer.make('The second one.') } } as const
    const committed = yield* relay(journal, asked.state, actKey('answer'), move)
    expect(committed.state.questions.get(questionKey)?.state).toMatchObject({ _tag: 'Answered', by: { _tag: 'Human' } })
    expect(committed.state.acts.get(actKey('answer'))?.phase).toMatchObject({ _tag: 'Applied' })
  }))),
))

// A checked fix value for the assessed task, reviewed to WaitingForOwner in the host session.
const waitingProposal = (journal: Journal, state: Project, value: ProposalValue) => Effect.gen(function* () {
  // The submission carries the encoded value: a staffing plan’s checked maps travel as arrays.
  const wire = Schema.encodeSync(ProposalValue)(value)
  const submitted = yield* cliProposal(journal, state, { ...proposalLine, move: 'submit',
    input: { subject: { _tag: 'Fix', task: taskKey }, value: wire } }, byPipeline)
  const draft = submitted.state.proposals.get(proposalKey)
  const live = submitted.state.sessions.get(session.key)
  if (!draft || live?._tag !== 'Live') throw new Error('Missing fix proposal')
  const assigned = yield* assignProposalReview(journal, draft, live, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...proposalLine, move: 'review',
    input: { findings: evidence('Holds', value), risk: majorRisk('The change is Major.') } },
  { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })
  return reviewed.state
})

const directionFix = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: 'Use the clearest wording.' })) })),
})

const waitingFix = (journal: Journal, state: Project) => Effect.gen(function* () {
  const assessed = (yield* assess(journal, state, 'Guidance')).state
  return yield* waitingProposal(journal, assessed, directionFix)
})

const waitingOnboarding = (
  journal: Journal, state: Project, key: Of<typeof ProposalKey>, value: ProposalValue,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const wire = Schema.encodeSync(ProposalValue)(value)
  const opened = yield* cliProposal(journal, state, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: wire } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: wire } })
  const proposal = submitted.state.proposals.get(key)
  const live = submitted.state.sessions.get(session.key)
  if (!proposal || live?._tag !== 'Live') throw new Error('Missing project proposal')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  return (yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { findings: evidence('Holds', value), risk: majorRisk('The change is Major.') } },
  { _tag: 'Review', session: live, ...line, queuedIn: proposal.changedIn })).state
})

const folded = (journal: Journal, state: Project) => Effect.gen(function* () {
  expect(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot())).toEqual(Result.succeed(state))
})

test('a fix send back relays through the waiting owner phase', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* waitingFix(journal, yield* raiseAfterReview(journal, (yield* working(journal)).state))
    expect(state.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    const committed = yield* relay(journal, state, actKey('sendback'), { _tag: 'SendBack', proposal: proposalKey, why: why('Tighten it.') })
    expect(committed.state.proposals.get(proposalKey)?.phase).toMatchObject({ _tag: 'Drafting', feedback: { _tag: 'Owner' } })
  }))),
))

test('accepting a direction fix relays the move and its recheck companions', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* raiseAfterReview(journal, (yield* working(journal)).state, taskKey, 'Holds')
    expect(done.tasks.get(taskKey)?.phase._tag).toBe('Done')
    const sent = yield* send(journal, done.read, task2)
    const began = (yield* staffInput(journal, { read: sent.state.read, line: 'Task', key: task2, move: 'next', input: {} })).state
    const raised = yield* raiseAfterReview(journal, began, task2)
    const assessed = (yield* assess(journal, raised, 'Guidance', task2)).state
    const value = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard,
        rules: standard.rules.map((rule) => ({ ...rule, brief: 'Use the clearest wording.' })) })),
    })
    const submitted = yield* cliProposal(journal, assessed, { ...proposalLine, move: 'submit',
      input: { subject: { _tag: 'Fix', task: task2 }, value } }, byPipeline)
    const draft = submitted.state.proposals.get(proposalKey)
    const live = submitted.state.sessions.get(session.key)
    if (!draft || live?._tag !== 'Live') throw new Error('Missing fix proposal')
    const assigned = yield* assignProposalReview(journal, draft, live, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...proposalLine, move: 'review',
      input: { findings: evidence('Holds', 'Direction'), risk: majorRisk('The direction changes.') } },
    { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })
    expect(reviewed.state.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* relay(journal, reviewed.state, actKey('accept'), { _tag: 'Accept', proposal: proposalKey })
    expect(accepted.state.proposals.get(proposalKey)?.phase).toMatchObject({ _tag: 'Accepted' })
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Task', 'applyFix'], ['Task', 'back'], ['Task', 'next'],
    ])
    expect(accepted.following[2]).toMatchObject({ key: taskKey, input: { _tag: 'Recheck' } })
    expect(accepted.state.acts.get(actKey('accept'))?.phase).toMatchObject({ in: accepted.following[0]?.number })
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
  }))),
))

test('the relay applies its move directly and leaves the act Applied', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    expect(Object.keys(actLine.null.moves)).toEqual(['relay'])
    expect(Object.keys(actLine).sort()).toEqual(['Applied', 'null'])
    const dropped = yield* relay(journal, state, actKey('bucket-drop'), dropMove(foundNow))
    expect(dropped.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Requested' })
    expect(dropped.state.acts.get(actKey('bucket-drop'))).toMatchObject({
      phase: { _tag: 'Applied', in: dropped.following[0]?.number } })
    expect(dropped.following.map(({ line, move }) => [line, move])).toEqual([['Task', 'stop']])
    yield* folded(journal, dropped.state)
    const sentSecond = yield* send(journal, dropped.state.read, task2)
    const beganSecond = (yield* staffInput(journal, { read: sentSecond.state.read, line: 'Task', key: task2, move: 'next', input: {} })).state
    const raised = yield* raiseAfterReview(journal, beganSecond, task2)
    const direct = yield* relay(journal, raised, actKey('bucket-direct'),
      { _tag: 'TakeAsIs', task: task2, why: why('The report is enough.') })
    expect(direct.state.acts.get(actKey('bucket-direct'))).toMatchObject({
      phase: { _tag: 'Applied', in: direct.following[0]?.number } })
    expect(direct.state.tasks.get(task2)?.phase).toMatchObject({ _tag: 'Done' })
    yield* folded(journal, direct.state)
    const sent = yield* send(journal, direct.state.read, TaskKey.make('task:third'))
    const tooBig = (yield* staffInput(journal, { read: sent.state.read, line: 'Task', key: TaskKey.make('task:third'),
      move: 'tooBig', input: { reason: 'TooBig', why: why('Too broad.') } })).state
    const split = yield* relay(journal, tooBig, actKey('bucket-split'),
      { _tag: 'Split', task: TaskKey.make('task:third'), partition: partitionFor('bucket') })
    expect(split.state.acts.get(actKey('bucket-split'))).toMatchObject({
      phase: { _tag: 'Applied', in: split.following[0]?.number } })
    expect(split.state.tasks.get(TaskKey.make('task:third'))?.phase._tag).toBe('Split')
    expect(split.following.map(({ line, move }) => [line, move])).toEqual([
      ['Task', 'split'], ['Task', 'open'], ['Task', 'open'],
    ])
    yield* folded(journal, split.state)
  }))),
))

test('a relayed accept applies a project-wide direction at once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:project-direction')
    const value = Schema.decodeUnknownSync(Direction)({
      ...promptDirection, name: 'Project guidance', brief: 'Write for the whole project.' })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    expect(waiting.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* relay(journal, waiting, actKey('project-direction'), { _tag: 'Accept', proposal: key })
    expect(accepted.state.acts.get(actKey('project-direction'))).toMatchObject({
      phase: { _tag: 'Applied', in: accepted.following[0]?.number } })
    expect(accepted.state.proposals.get(key)?.phase).toMatchObject({ _tag: 'Accepted', number: 1 })
    // A direction proposal needs no Project.apply; its acceptance is the guidance itself.
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([['Proposal', 'accept']])
    expect(acceptedDirections(accepted.state, journalGuidance(journal).snapshot()).map(({ value: versioned }) => String(versioned.name)))
      .toContain('Project guidance')
    yield* folded(journal, accepted.state)
  }))),
))

test('a relayed accept applies a responsibility edit at once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:host-responsibility')
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Role', change: { _tag: 'Edited', role: host.key, icon: host.icon,
      summary: { lead: 'Guide the whole project', points: ['Owns the project guidance.'] }, introduction: 'Read the project and its evidence.',
      duties: ['Guide the work to its direction.'] } })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    const accepted = yield* relay(journal, waiting, actKey('responsibility'), { _tag: 'Accept', proposal: key })
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    expect(accepted.state.acts.get(actKey('responsibility'))).toMatchObject({
      phase: { _tag: 'Applied', in: accepted.following[0]?.number } })
    const responsibility = responsibilityOf(accepted.state, host.key)
    expect(Number(responsibility?.number)).toBe(2)
    expect(String(responsibility?.value.summary.lead)).toBe('Guide the whole project')
    expect(responsibility?.value.summary.points.map(String)).toEqual(['Owns the project guidance.'])
    yield* folded(journal, accepted.state)
  }))),
))

test('a relayed accept adds a new work role at once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:writer')
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Role', change: { _tag: 'Added', name: 'Writer', icon: 'https://example.test/roles/writer.svg', summary: { lead: 'Write results', points: ['The role owns its output.'] },
      introduction: 'Read the brief and the direction.', duties: ['Write the assigned result.'] } })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    const accepted = yield* relay(journal, waiting, actKey('new-role'), { _tag: 'Accept', proposal: key })
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    expect(accepted.state.acts.get(actKey('new-role'))).toMatchObject({
      phase: { _tag: 'Applied', in: accepted.following[0]?.number } })
    const added = roleOf(accepted.state.roles, RoleKey.make('role:writer'))
    expect(added).toMatchObject({ name: 'Writer' })
    expect(Number(responsibilityOf(accepted.state, RoleKey.make('role:writer'))?.number)).toBe(1)
    yield* folded(journal, accepted.state)
  }))),
))

test('a relayed Remove removes a waiting proposal at once', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:relayed-writer')
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Role', change: { _tag: 'Added', name: 'Writer', icon: 'https://example.test/roles/writer.svg', summary: { lead: 'Write results', points: ['The role owns its output.'] },
      introduction: 'Read the brief and the direction.', duties: ['Write the assigned result.'] } })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    expect(waiting.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const removed = yield* relay(journal, waiting, actKey('remove-proposal'),
      { _tag: 'Remove', proposal: key, why: why('Not now.') })
    expect(removed.state.proposals.get(key)?.phase._tag).toBe('Removed')
    expect(removed.following.map(({ line, move }) => [line, move])).toEqual([['Proposal', 'remove']])
    expect(removed.state.acts.get(actKey('remove-proposal'))).toMatchObject({
      move: { _tag: 'Remove', proposal: key, why: why('Not now.') },
      phase: { _tag: 'Applied', in: removed.following[0]?.number },
    })
    yield* folded(journal, removed.state)
  }))),
))

test('an out-of-order second act is refused and the first stands', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const assessed = (yield* assess(journal, raised, 'Staff')).state
    const first = yield* relay(journal, assessed, actKey('again-one'), { _tag: 'TryAgain', task: taskKey })
    expect(first.state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
    const second = yield* Effect.result(relay(journal, first.state, actKey('again-two'), { _tag: 'TryAgain', task: taskKey },
      { text: 'Again.', read: assessed.read }))
    expect(code(second)).toBe('Stale')
    expect(yield* journal.eventsAfter(first.state.read)).toEqual([])
  }))),
))

test('a Working drop request needs no finding through the Act path', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const requested = yield* relay(journal, state, actKey('drop-request'), dropMove())
    expect(requested.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Requested', work: { _tag: 'Attempt' },
    })
    expect(requested.state.acts.get(actKey('drop-request'))).toMatchObject({
      phase: { _tag: 'Applied', in: requested.following[0]?.number } })
    expect(requested.following.map(({ line, move }) => [line, move])).toEqual([['Task', 'stop']])
    yield* folded(journal, requested.state)
  }))),
))

test('a Working drop relayed with a finding records the ordinary request', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const requested = yield* relay(journal, state, actKey('drop-found'), dropMove(foundNow))
    expect(requested.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Requested' })
    expect(requested.state.acts.get(actKey('drop-found'))?.phase).toMatchObject({ _tag: 'Applied' })
  }))),
))

test('the session line still refuses a host’s ended observation', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const refused = yield* Effect.result(hostIn(journal, state, { read: state.read, line: 'Session',
      key: binding(state).key, move: 'next', input: { observed: { _tag: 'Ended', usage: { _tag: 'NotReported' } } } }))
    expect(['InvalidInput', 'WrongActor']).toContain(code(refused))
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('a reviewing proposal is not relayable as a send back', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const assessed = (yield* assess(journal, raised, 'Guidance')).state
    const submitted = yield* cliProposal(journal, assessed, { ...proposalLine, move: 'submit',
      input: { subject: { _tag: 'Fix', task: taskKey }, value: direction } }, byPipeline)
    expect(submitted.state.proposals.get(proposalKey)?.phase._tag).toBe('Reviewing')
    const refused = yield* Effect.result(relay(journal, submitted.state, actKey('bad-sendback'),
      { _tag: 'SendBack', proposal: proposalKey, why: why('No.') }))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(submitted.state.read)).toEqual([])
  }))),
))

test('a relayed drop of a Done task is refused with the phase reason', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const done = yield* raiseAfterReview(journal, (yield* working(journal)).state, taskKey, 'Holds')
    expect(done.tasks.get(taskKey)?.phase._tag).toBe('Done')
    const drop = yield* Effect.result(relay(journal, done, actKey('drop-done'), dropMove()))
    expect(code(drop)).toBe('InvalidInput')
    expect(String(Result.isFailure(drop) ? drop.failure.why : undefined)).toContain('Done')
    expect(yield* journal.eventsAfter(done.read)).toEqual([])
  }))),
))

test('a relayed split of a Working task is refused with the phase reason', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const workingState = (yield* working(journal)).state
    const refused = yield* Effect.result(relay(journal, workingState, actKey('split-working'),
      { _tag: 'Split', task: taskKey, partition: { why: why('One part.'), reviewFit: why('One review.'), parts: [
        { task: TaskKey.make('task:split-a'), name: Name.make('Part A'), summary: Summary.make({ lead: Words.make('Do part A.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do part A.'),
          stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'), order: { _tag: 'Independent' }, why: why('Fits one attempt.'), labels: [], artifact: { _tag: 'None' as const } },
      ] } }))
    expect(code(refused)).toBe('InvalidInput')
    expect(String(Result.isFailure(refused) ? refused.failure.why : undefined)).toContain('Working')
    expect(yield* journal.eventsAfter(workingState.read)).toEqual([])
  }))),
))

test('the owner may back a raised task the sender sent', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const workingState = (yield* working(journal)).state
    const oldSummary = workingState.tasks.get(taskKey)!.summary
    expect(String(oldSummary.lead)).toBe('Supply a result.')
    const raised = (yield* staffInput(journal, { ...taskLine, read: workingState.read, move: 'raise',
      input: { attempt: 1, reason: 'WrongTask', evidence: [artifactQuote] } })).state
    expect(raised.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'WrongTask' } })
    const summary = Summary.make({ lead: Words.make('Keep the report to one page.'), points: [Words.make('Cite one source.')] })
    const committed = yield* relay(journal, raised, actKey('back'),
      { _tag: 'Back', task: taskKey, summary, brief: Brief.make('Narrow the report to one page.'), why: why('One page is enough.') })
    const backed = committed.state.tasks.get(taskKey)!
    expect(backed.phase).toMatchObject({ _tag: 'Sent' })
    expect(String(backed.brief)).toBe('Narrow the report to one page.')
    expect(backed.summary).toEqual(summary)
    expect(backed.summary).not.toEqual(oldSummary)
    expect(String(backed.summary.lead)).not.toBe('Supply a result.')
  }))),
))

test('a relayed try again keeps every pipeline fact', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const assessed = (yield* assess(journal, raised, 'Staff')).state
    const committed = yield* relay(journal, assessed, actKey('again'), { _tag: 'TryAgain', task: taskKey })
    expect(committed.state.tasks.get(taskKey)).toMatchObject({ automaticRetry: { _tag: 'Used' }, phase: { _tag: 'Sent' } })
    expect('automaticRetry' in committed.state.tasks.get(taskKey)!.phase).toBe(false)
    expect(committed.event.actor).toEqual({ _tag: 'Session', key: binding(assessed).key })
    expect(committed.following[0]?.actor).toEqual({ _tag: 'Human' })
  }))),
))

test('a split relayed on a TooBig task applies at once and opens its parts', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const raised = (yield* staffInput(journal, { ...taskLine, read: state.read, move: 'raise',
      input: { attempt: 1, reason: 'TooBig', evidence: [artifactQuote] } })).state
    const partition = { why: why('One part per section.'), reviewFit: why('One review.'), parts: [
      { task: TaskKey.make('task:part-a'), name: Name.make('Part A'), summary: Summary.make({ lead: Words.make('Do part A.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do part A.'), stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'),
        order: { _tag: 'Independent' }, why: why('This fits one attempt.'), labels: [], artifact: { _tag: 'None' as const } },
      { task: TaskKey.make('task:part-b'), name: Name.make('Part B'), summary: Summary.make({ lead: Words.make('Do part B.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do part B.'), stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'),
        order: { _tag: 'Independent' }, why: why('This fits one attempt.'), labels: [], artifact: { _tag: 'None' as const } },
    ] } as const
    const committed = yield* relay(journal, raised, actKey('split'), { _tag: 'Split', task: taskKey, partition })
    expect(committed.following.map(({ line, move }) => [line, move])).toEqual([['Task', 'split'], ['Task', 'open'], ['Task', 'open']])
    expect(committed.state.acts.get(actKey('split'))).toMatchObject({
      phase: { _tag: 'Applied', in: committed.following[0]?.number } })
    expect(committed.state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(committed.state.tasks.has(TaskKey.make('task:part-a'))).toBe(true)
    yield* folded(journal, committed.state)
  }))),
))

test('a relay based on a stale read is refused and leaves no act', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const staleRead = raised.read
    const changed = (yield* assess(journal, raised, 'Staff')).state
    const stale = yield* Effect.result(relay(journal, changed, actKey('stale'), dropMove(foundNow), { read: staleRead }))
    expect(code(stale)).toBe('Stale')
    expect(changed.acts.has(actKey('stale'))).toBe(false)
    expect(yield* journal.eventsAfter(changed.read)).toEqual([])
  }))),
))

test('duplicate keys are refused and the first act stands', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const move = { _tag: 'TakeAsIs', task: taskKey, why: why('Enough.') } as const
    const applied = yield* relay(journal, raised, actKey('one'), move)
    expect(applied.state.tasks.get(taskKey)?.phase._tag).toBe('Done')
    const duplicate = yield* Effect.result(relay(journal, applied.state, actKey('one'), move))
    expect(code(duplicate)).toBe('Stale')
    const second = yield* Effect.result(relay(journal, applied.state, actKey('two'), move))
    expect(code(second)).toBe('WrongMove')
    expect(yield* journal.eventsAfter(applied.state.read)).toEqual([])
  }))),
))

test('only the bound host may relay an owner act', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const move = dropMove(foundNow)
    const byOwner = yield* Effect.result(ownerInput(journal, { read: state.read, line: 'Act', key: actKey('forged'),
      move: 'relay', input: { words: words('I said so.'), move } }))
    expect(code(byOwner)).toBe('WrongActor')
    const byStaff = yield* Effect.result(staffInput(journal, { read: state.read, line: 'Act', key: actKey('guarded'),
      move: 'relay', input: { words: words('The staff said so.'), move } }))
    expect(code(byStaff)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('the move union refuses an unknown shape and a staff-addressed answer', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    expect(Schema.decodeUnknownResult(ActMove)({ _tag: 'SessionEnd' })).toMatchObject({ _tag: 'Failure' })
    const questionKey = QuestionKey.make('question:staff')
    const asked = yield* cliQuestion(journal, ownerAuthority, 'question', session.staff, state.read,
      Bun.YAML.stringify({ key: questionKey, text: 'Which report?', expects: { _tag: 'ShortAnswer' }, owner: { _tag: 'Project' } }))
    const refused = yield* Effect.result(relay(journal, asked.state, actKey('staff-answer'),
      { _tag: 'Answer', owner: { _tag: 'Project' }, key: questionKey, answer: { _tag: 'ShortAnswer', text: ShortAnswer.make('Mine.') } }))
    expect(code(refused)).toBe('InvalidInput')
  }))),
))

test('a failed move append leaves no act', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const write = (sql: string) => Effect.sync(() => {
      const db = new Database(join(path, 'journal.db'))
      try { db.exec(sql) } finally { db.close() }
    })
    yield* write(`CREATE TRIGGER fail_act_move BEFORE INSERT ON project_event WHEN NEW.number = ${state.read + 2}
      BEGIN SELECT RAISE(ABORT, 'test interrupted append'); END`)
    const move = { _tag: 'TakeAsIs', task: taskKey, why: why('Enough.') } as const
    const failed = yield* Effect.result(relay(journal, state, actKey('blocked'), move))
    expect(code(failed)).toBe('Unavailable')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
    yield* write('DROP TRIGGER fail_act_move')
    const committed = yield* relay(journal, state, actKey('blocked'), move)
    expect(committed.state.acts.get(actKey('blocked'))?.phase._tag).toBe('Applied')
  }))),
))

test('the CLI relays a direct move on a started project', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const asHost = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: binding(state) } as const) }))
    const relayed = yield* projectActCommand(journal, state.read,
      Bun.YAML.stringify({ key: actKey('cli-take'), words: 'Take it as is.',
        move: { _tag: 'TakeAsIs', task: taskKey, why: why('The report is enough.') } })).pipe(asHost)
    expect(relayed.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    expect(relayed.state.acts.get(actKey('cli-take'))?.phase).toMatchObject({ _tag: 'Applied' })
  }))),
))

test('the CLI refuses a Start relay after onboarding', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state)
    const asHost = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: binding(active) } as const) }))
    const refused = yield* Effect.result(projectActCommand(journal, active.read,
      Bun.YAML.stringify({ key: actKey('cli-start'), words: 'Start now.', move: { _tag: 'Start' } })).pipe(asHost))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(active.read)).toEqual([])
  }))),
))

test('a relayed AddBudget extends a Budget-raised run', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const started = (yield* startFixtureSession(journal, active)).state
    const live = binding(started)
    const runKey = TaskKey.make('task:run-proof')
    const { key: _key, ...baseDraft } = draftFor(started, runKey)
    const draft = {
      ...baseDraft,
      run: { _tag: 'Run' as const, basis: { _tag: 'None' as const },
        budget: { tokens: { _tag: 'Limited' as const, max: TokenCount.make(5) }, minutes: { _tag: 'Unlimited' as const } },
        concurrency: ConcurrencyLimit.make(1) },
    }
    const sent = yield* sendTask(journal, runKey, started.read, draft).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))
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
    const committed = yield* relay(journal, restarted.state, actKey('add-budget'), {
      _tag: 'AddBudget', task: runKey,
      value: { tokens: { _tag: 'Limited', max: TokenCount.make(20) }, minutes: { _tag: 'Unlimited' } },
    })
    expect(committed.state.acts.get(actKey('add-budget'))).toMatchObject({
      move: { _tag: 'AddBudget', task: runKey }, phase: { _tag: 'Applied', in: committed.following[0]?.number },
    })
    expect(committed.following.map(({ line, move }) => [line, move])).toEqual([['Task', 'addBudget']])
    expect(committed.state.tasks.get(runKey)?.phase._tag).toBe('Sent')
    yield* folded(journal, committed.state)
  }))),
))

test('the page card and session updates show the words and applied move', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const applied = yield* relay(journal, state, actKey('card'), dropMove(foundNow), { text: 'Drop it, please.' })
    const act = applied.state.acts.get(actKey('card'))!
    expect(act.phase._tag).toBe('Applied')
    expect(actCardWords(applied.state, act).map(String).slice(0, 3)).toEqual([
      'Relayed act ' + actKey('card') + ' · Applied',
      'Relayed by ' + staff.name + ' (' + binding(applied.state).key + ')',
      'Words: Drop it, please.',
    ])
    expect(relayedActWords(applied.state, act)).toContain('Move: Drop task ' + taskKey)
    expect(relayedActWords(applied.state, act)).toContain('Applied in event ' + act.phase.in)
    const updates = sessionUpdates(applied.state, binding(applied.state), yield* journal.eventsAfter(state.read), state.read)
    expect(updates.map((event) => [event.line, event.move])).toContainEqual(['Act', 'relay'])
    const relayEvent = updates.find((event) => event.line === 'Act')!
    expect(sessionUpdateWords(applied.state, binding(applied.state), relayEvent)).toContain('Words: Drop it, please.')
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    expect(page.current()?.acts.get(actKey('card'))).toEqual(act)
    const feed = yield* projectEvents(journal, state.read)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => feed.json())))).toEqual(applied.state)
    expect(projectTaskWords(applied.state, applied.state.tasks.get(taskKey)!)).toContain('Words: Drop it, please.')
  }))),
))

const settledFinding = Schema.decodeUnknownSync(Found)({ _tag: 'Finished', evidence: [artifactQuote] })

// A root task whose working session ended after an owner drop request, with a live replacement host.
const unsettledDroppedRoot = (journal: Journal, recordedWhy: Of<typeof Rationale>) => Effect.gen(function* () {
  const started = (yield* working(journal)).state
  const requested = (yield* ownerInput(journal, {
    read: started.read, line: 'Task', key: taskKey, move: 'drop', input: { why: recordedWhy },
  })).state
  if (requested.tasks.get(taskKey)?.phase._tag !== 'Requested')
    throw new Error('Expected a requested stop')
  const dropped = (yield* observeSession(journal, requested, session.key, 'Ended')).state
  const current = dropped.tasks.get(taskKey)
  if (current?.phase._tag !== 'Dropped' || unsettledAttempt(current) !== AttemptNumber.make(1))
    throw new Error('Expected an unsettled dropped root task')
  const replacementKey = StaffSessionKey.make('session:' + '9'.repeat(32))
  return (yield* startSession(journal, dropped, {
    key: replacementKey, staff: staff.key, address: session.address, staffedIn: staffedIn(dropped),
  })).state
})

test('a relayed drop on an unsettled dropped root task refuses a different rationale', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = yield* unsettledDroppedRoot(journal, why('The root is no longer needed.'))
    const wrongKey = actKey('root-settle-wrong')
    const wrongMove = {
      _tag: 'Drop' as const, task: taskKey, why: why('A different reason.'), found: settledFinding,
    }
    const expectedWhy = why('Report the finding under the task’s recorded drop reason.')
    expect(moveProblem(project, wrongMove)).toBe(expectedWhy)
    const refused = yield* Effect.result(relay(journal, project, wrongKey, wrongMove, {
      text: 'The owner stops this task.',
    }))
    expect(refused).toMatchObject({
      _tag: 'Failure',
      failure: { code: 'InvalidInput', why: expectedWhy },
    })
    const after = yield* readOpenProject(journal)
    expect(after.acts.has(wrongKey)).toBe(false)
    expect(after.read).toBe(project.read)
    expect(yield* journal.eventsAfter(project.read)).toEqual([])
  }))),
))

test('a relayed drop settles an unsettled dropped root task under its recorded rationale', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const recordedWhy = why('The root is no longer needed.')
    const project = yield* unsettledDroppedRoot(journal, recordedWhy)
    const key = actKey('root-settle')
    const move = { _tag: 'Drop' as const, task: taskKey, why: recordedWhy, found: settledFinding }
    expect(moveProblem(project, move)).toBeUndefined()
    expect(ordinaryMove(project, move)).toMatchObject({ from: 'Dropped', move: 'drop' })
    const relayed = yield* relay(journal, project, key, move, { text: 'The owner stops this task.' })
    expect(relayed.state.acts.get(key)?.phase._tag).toBe('Applied')
    const settledNow = relayed.state.tasks.get(taskKey)!
    expect(settledNow.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(settledNow)).toBeUndefined()
    const event = [relayed.event, ...relayed.following].find((candidate) =>
      candidate.line === 'Task' && candidate.key === taskKey && candidate.from === 'Dropped' && candidate.move === 'drop')
    if (!event) throw new Error('Expected the settle drop event')
    expect(relayedMove(relayed.state, event.number, 'Drop')?.key).toBe(key)
    const after = yield* readOpenProject(journal)
    const settled = after.tasks.get(taskKey)!
    expect(settled.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(settled)).toBeUndefined()
    expect(relayedMove(after, event.number, 'Drop')?.key).toBe(key)
    yield* folded(journal, relayed.state)
  }))),
))

// A project paused in Activating after onboarding Start, with the host staff's live session still running.
const activatingProject = (journal: Journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  const liveState = yield* startFixtureSession(journal, opened.state)
  const live = liveState.state.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing live onboarding host')
  const key = ProposalKey.make('proposal:activation-direction')
  const line = { line: 'Proposal', key } as const
  const drafted = yield* cliProposal(journal, liveState.state, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: direction } })
  const started = yield* submit(journal, { read: submitted.state.read, line: 'Act', key: actKey('start-activating'),
    move: 'relay', input: { words: words('Accept and activate.'), move: { _tag: 'Start' } } }).pipe(
    Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))
  return { state: started.state, live }
})

test('a relayed Usage act records Reported usage via Session.report on an Ended session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const ended = yield* observeSession(journal, state, session.key, 'Ended')
    const nextHostKey = StaffSessionKey.make('session:' + '7'.repeat(32))
    const restarted = yield* startSession(journal, ended.state, {
      key: nextHostKey, staff: staff.key, address: session.address, staffedIn: staffedIn(ended.state),
    })
    const move = { _tag: 'Usage' as const, session: session.key, tokens: TokenCount.make(1234) }
    const committed = yield* relay(journal, restarted.state, actKey('usage'), move, { text: 'Record 1234 tokens.' })
    expect(committed.following.map(({ line, move: name, actor }) => [line, name, actor._tag])).toEqual([
      ['Session', 'report', 'Human'],
    ])
    expect(committed.state.sessions.get(session.key)).toMatchObject({
      _tag: 'Ended', usage: { _tag: 'Reported', tokens: TokenCount.make(1234) },
    })
    expect(committed.state.acts.get(actKey('usage'))).toMatchObject({
      move, phase: { _tag: 'Applied', in: committed.following[0]!.number },
    })
    yield* folded(journal, committed.state)
  }))),
))

test('ordinaryMove maps Usage on a Paused session to Session.report', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const paused = (yield* observeSession(journal, state, session.key, 'Paused')).state
    const move = { _tag: 'Usage' as const, session: session.key, tokens: TokenCount.make(77) }
    expect(ordinaryMove(paused, move)).toEqual({
      line: 'Session', key: session.key, from: 'Paused', move: 'report',
      input: { usage: { _tag: 'Reported', tokens: TokenCount.make(77) } },
    })
  }))),
))

test('a relayed Usage act refuses a Live session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const refused = yield* Effect.result(relay(journal, state, actKey('usage-live'), {
      _tag: 'Usage', session: binding(state).key, tokens: TokenCount.make(50),
    }))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))

test('a relayed Activation act succeeds during Activating from the host’s live session with no following move', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live } = yield* activatingProject(journal)
    expect(state.phase._tag).toBe('Activating')
    expect(boundHostSession(state)).toBeUndefined()
    expect(relayingHostSession(state)?.key).toBe(live.key)
    const move = { _tag: 'Activation' as const, step: 'Resume' as const }
    const committed = yield* submit(journal, { read: state.read, line: 'Act', key: actKey('activation-resume'),
      move: 'relay', input: { words: words('Resume activation.'), move } }).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))
    expect(committed.following).toEqual([])
    expect(committed.state.acts.get(actKey('activation-resume'))).toMatchObject({
      move, relayedBy: live.key, askedIn: committed.event.number,
      phase: { _tag: 'Applied', in: committed.event.number },
    })
    yield* folded(journal, committed.state)
  }))),
))

test('a relayed Activation act succeeds during RollingBack from the host’s live session', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live } = yield* activatingProject(journal)
    const rollingBack = (yield* commitProjectMove(journal, { _tag: 'Human' }, state.read, () =>
      Result.succeed({ line: 'Project', from: 'Activating', move: 'back', input: { why: why('Stop activation.') } }))).state
    expect(rollingBack.phase._tag).toBe('RollingBack')
    expect(boundHostSession(rollingBack)).toBeUndefined()
    expect(relayingHostSession(rollingBack)?.key).toBe(live.key)
    const move = { _tag: 'Activation' as const, step: 'Rollback' as const }
    const committed = yield* submit(journal, { read: rollingBack.read, line: 'Act', key: actKey('activation-rollback'),
      move: 'relay', input: { words: words('Finish rollback.'), move } }).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) }))
    expect(committed.following).toEqual([])
    expect(committed.state.acts.get(actKey('activation-rollback'))).toMatchObject({
      move, relayedBy: live.key, phase: { _tag: 'Applied', in: committed.event.number },
    })
    yield* folded(journal, committed.state)
  }))),
))

test('relaying the same Activation step again under a new act key succeeds', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state, live } = yield* activatingProject(journal)
    const move = { _tag: 'Activation' as const, step: 'Relaunch' as const }
    const asHost = Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host' as const, session: live }) })
    const first = yield* submit(journal, { read: state.read, line: 'Act', key: actKey('activation-first'),
      move: 'relay', input: { words: words('Relaunch activation.'), move } }).pipe(asHost)
    const second = yield* submit(journal, { read: first.state.read, line: 'Act', key: actKey('activation-second'),
      move: 'relay', input: { words: words('Relaunch activation again.'), move } }).pipe(asHost)
    expect(second.following).toEqual([])
    expect(second.state.acts.get(actKey('activation-first'))?.phase).toEqual({ _tag: 'Applied', in: first.event.number })
    expect(second.state.acts.get(actKey('activation-second'))?.phase).toEqual({ _tag: 'Applied', in: second.event.number })
    yield* folded(journal, second.state)
  }))),
))

test('a relayed Activation Rollback is refused once the project is Started', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const refused = yield* Effect.result(relay(journal, state, actKey('activation-rollback-started'), {
      _tag: 'Activation', step: 'Rollback',
    }))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(state.read)).toEqual([])
  }))),
))
