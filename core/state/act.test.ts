import { expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { dirname, join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { observeSession, readOpenProject, startChild } from '../actions/staff-session.ts'
import { journalGuidance } from '../services/project.ts'
import { Authority, submit } from '../actions/project.ts'
import { recordTaskCommands } from '../actions/task.ts'
import { assignProposalReview } from '../actions/proposal.ts'
import {
  ActMove, Direction, FoundField, Brief, HostWait, Markdown, ModelName, Name, ProposalKey, QuestionKey, Rationale, ReadPosition, Summary,
  Partition, ProposalValue, RelayedActKey, RetryLimit, projectStaffing, responsibilityOf, roleOf, Risk, RoleKey, ShortAnswer, StaffingPlan, staffingVersion, TaskKey, Words, actLine, boundHostSession,
  settingsOf, settingsVersion,
  type Of, type Project,
} from '../schema/project.ts'
import type { Journal } from '../services/project.ts'
import { fold } from './project.ts'
import { create, host, open, ownerInput, session, staff, staffInput, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, settingsValue } from '../../src/store/proposal.probe.ts'
import {
  activateTasks, artifactQuote, promptDirection, reportReview, resultInput, send,
  taskKey, taskLine, toWorking,
} from '../../src/store/task.probe.ts'
import { cliQuestion, ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { projectActCommand } from '../../adapters/cli/commands/project.ts'
import { runProjectCli } from '../../adapters/cli/project.ts'
import { projectTaskWords, relayedActWords, sessionUpdateWords } from '../../adapters/words/project.ts'
import { projectEvents, projectSnapshot } from '../../adapters/web/project.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { actCardWords } from '../../adapters/web/app/project-act.ts'
import { proposalMoves } from '../derived/project/review.ts'
import { acceptedDirections, nextStep } from '../derived/project/next-step.ts'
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
// The host states a risk only for the judged split move; every other move derives it.
type RelayMove = Of<typeof ActMove> | {
  readonly _tag: 'Split'
  readonly task: Of<typeof TaskKey>
  readonly partition: Of<typeof Partition>
}
const relay = (
  journal: Journal, project: Project, key: Of<typeof RelayedActKey>, move: RelayMove,
  options: { readonly text?: string; readonly judged?: Of<typeof Risk>; readonly read?: Of<typeof ReadPosition> } = {},
) => {
  // A forged judgement on another move keeps the old top-level key so the checked shape
  // refuses it as excess input. An unjudged split is handed over without risk so the same
  // checked shape refuses the missing judgement.
  const judged = options.judged
  const input = judged === undefined ? { move }
    : move._tag === 'Split' ? { move: { ...move, risk: judged } }
      : { move, risk: judged }
  return hostIn(journal, project, { read: options.read ?? project.read, line: 'Act', key, move: 'relay',
    input: { words: words(options.text ?? 'The owner said so.'), ...input } as { words: Of<typeof Markdown>; move: Of<typeof ActMove> } })
}
const risky = (text = 'This cannot be undone.') => ({ _tag: 'Risky', why: why(text) } as const)
const askedWhy = 'This move waits for the owner’s yes.'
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
const accept = (journal: Journal, read: Of<typeof ReadPosition>, key: Of<typeof RelayedActKey>) =>
  ownerInput(journal, { read, line: 'Act', key, move: 'accept', input: {} })
const decline = (journal: Journal, read: Of<typeof ReadPosition>, key: Of<typeof RelayedActKey>, text = 'Not now.') =>
  ownerInput(journal, { read, line: 'Act', key, move: 'decline', input: { why: why(text) } })
const withdraw = (journal: Journal, project: Project, key: Of<typeof RelayedActKey>, text = 'The words became moot.') =>
  hostIn(journal, project, { read: project.read, line: 'Act', key, move: 'withdraw', input: { why: why(text) } })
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

test('the removed Start relay is refused and activation already started work', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state)
    expect(active.phase._tag).toBe('Started')
    expect(Schema.decodeUnknownResult(ActMove)({ _tag: 'Start' })).toMatchObject({ _tag: 'Failure' })
    const removed = { _tag: 'Start' } as unknown as Of<typeof ActMove>
    const refused = yield* Effect.result(relay(journal, active, actKey('start'), removed))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(active.read)).toEqual([])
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
      input: { value: wire, risk: { _tag: 'None' } } }, asHost)
    const draft = submitted.state.proposals.get(key)
    if (!draft) throw new Error('Missing staffing proposal')
    expect(draft.phase._tag).toBe('Reviewing')
    const live = binding(submitted.state)
    const assigned = yield* assignProposalReview(journal, draft, live, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { facts: evidence('Holds', 'Staffing') } },
    { _tag: 'Review', session: live, ...line, queuedIn: draft.changedIn })
    expect(reviewed.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const asked = yield* relay(journal, reviewed.state, actKey('started-staffing'), { _tag: 'Accept', proposal: key })
    expect(asked.state.acts.get(actKey('started-staffing'))?.phase).toEqual({ _tag: 'Asked' })
    const accepted = yield* accept(journal, asked.state.read, actKey('started-staffing'))
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'],
    ])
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
    input: { subject: { _tag: 'Fix', task: taskKey }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value: wire } }, byPipeline)
  const draft = submitted.state.proposals.get(proposalKey)
  const live = submitted.state.sessions.get(session.key)
  if (!draft || live?._tag !== 'Live') throw new Error('Missing fix proposal')
  const assigned = yield* assignProposalReview(journal, draft, live, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, { ...proposalLine, move: 'review',
    input: { facts: evidence('Holds', value._tag, { _tag: 'Risky', why: Rationale.make('It changes the direction beyond a scoped addition.') }) } },
  { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })
  return reviewed.state
})

const directionFix = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: 'Use the clearest wording.' })) })),
})

// The staffing the assessed task needs: a stronger model for the staff that served its role.
// Encoding the plan turns its checked maps into arrays, so the fixture round-trips the record.
const staffingFix = (state: Project): ProposalValue => {
  const plan = projectStaffing(state)
  if (!plan || !staffingVersion(state)) throw new Error('Expected accepted staffing')
  const staff = new Map([...plan.staff].map(([key, row]) => [key, { ...row, model: ModelName.make('stronger') }]))
  const encoded = Schema.encodeSync(StaffingPlan)({ staff, subscriptions: plan.subscriptions })
  return { _tag: 'Staffing', ...Schema.decodeUnknownSync(StaffingPlan)(encoded) }
}

const waitingFix = (journal: Journal, state: Project) => Effect.gen(function* () {
  const assessed = (yield* assess(journal, state, 'Guidance')).state
  return yield* waitingProposal(journal, assessed, directionFix)
})

// One staff miss earns the automatic retry; the second miss makes a staffing fix the case.
const raiseAgain = (journal: Journal, state: Project) => Effect.gen(function* () {
  const began = (yield* staffInput(journal, { read: state.read, line: 'Task', key: taskKey, move: 'next', input: {} })).state
  return yield* raiseAfterReview(journal, began)
})

const waitingOnboarding = (
  journal: Journal, state: Project, key: Of<typeof ProposalKey>, value: ProposalValue,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key } as const
  const wire = Schema.encodeSync(ProposalValue)(value)
  const opened = yield* cliProposal(journal, state, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: wire } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: wire, risk: { _tag: 'None' } } })
  const proposal = submitted.state.proposals.get(key)
  const live = submitted.state.sessions.get(session.key)
  if (!proposal || live?._tag !== 'Live') throw new Error('Missing project proposal')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  return (yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', value._tag) } },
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
      input: { subject: { _tag: 'Fix', task: task2 }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value } }, byPipeline)
    const draft = submitted.state.proposals.get(proposalKey)
    const live = submitted.state.sessions.get(session.key)
    if (!draft || live?._tag !== 'Live') throw new Error('Missing fix proposal')
    const assigned = yield* assignProposalReview(journal, draft, live, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...proposalLine, move: 'review',
      input: { facts: evidence('Holds', 'Direction', { _tag: 'Risky', why: Rationale.make('It changes the direction beyond a scoped addition.') }) } },
    { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })
    expect(reviewed.state.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    const asked = yield* relay(journal, reviewed.state, actKey('accept'), { _tag: 'Accept', proposal: proposalKey })
    expect(asked.state.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* accept(journal, asked.state.read, actKey('accept'))
    expect(accepted.state.proposals.get(proposalKey)?.phase).toMatchObject({ _tag: 'Accepted' })
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Task', 'applyFix'], ['Task', 'back'], ['Task', 'next'],
    ])
    expect(accepted.following[2]).toMatchObject({ key: taskKey, input: { _tag: 'Recheck' } })
    expect(accepted.state.acts.get(actKey('accept'))?.phase).toMatchObject({ in: accepted.following[0]?.number })
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Reviewing' })
  }))),
))

test('the relay derives its destination and risk from the move bucket', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    // One move name; the bucket decides Applied or Asked (B24).
    expect(Object.keys(actLine.null.moves)).toEqual(['relay'])
    const asked = yield* relay(journal, state, actKey('bucket-ask'), dropMove(foundNow))
    expect(asked.state.acts.get(actKey('bucket-ask'))).toMatchObject({
      phase: { _tag: 'Asked' } })
    expect(asked.following).toEqual([])
    const forgedAsk = yield* Effect.result(relay(journal, asked.state, actKey('bucket-forged-ask'),
      dropMove(foundNow), { judged: { _tag: 'Direct' } }))
    expect(code(forgedAsk)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(asked.state.read)).toEqual([])
    const raised = yield* raiseAfterReview(journal, asked.state)
    const forgedDirect = yield* Effect.result(relay(journal, raised, actKey('bucket-forged-direct'),
      { _tag: 'TakeAsIs', task: taskKey, why: why('The report is enough.') }, { judged: risky() }))
    expect(code(forgedDirect)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(raised.read)).toEqual([])
    const direct = yield* relay(journal, raised, actKey('bucket-direct'),
      { _tag: 'TakeAsIs', task: taskKey, why: why('The report is enough.') })
    expect(direct.state.acts.get(actKey('bucket-direct'))).toMatchObject({
      phase: { _tag: 'Applied' } })
    // The judged split move keeps the host’s own risk judgement.
    const sent = yield* send(journal, direct.state.read, task2)
    const tooBig = (yield* staffInput(journal, { read: sent.state.read, line: 'Task', key: task2, move: 'tooBig',
      input: { reason: 'TooBig', why: why('Too broad.') } })).state
    const unjudged = yield* Effect.result(relay(journal, tooBig, actKey('bucket-split-none'),
      { _tag: 'Split', task: task2, partition: partitionFor('bucket') }))
    expect(code(unjudged)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(tooBig.read)).toEqual([])
    const judged = yield* relay(journal, tooBig, actKey('bucket-split-direct'),
      { _tag: 'Split', task: task2, partition: partitionFor('bucket') }, { judged: { _tag: 'Direct' } })
    expect(judged.state.acts.get(actKey('bucket-split-direct'))).toMatchObject({
      move: { risk: { _tag: 'Direct' } }, phase: { _tag: 'Applied' } })
    expect(judged.state.tasks.get(task2)?.phase._tag).toBe('Split')
  }))),
))

test('a relayed accept applies a project-wide direction on the owner’s yes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:project-direction')
    const value = Schema.decodeUnknownSync(Direction)({
      ...promptDirection, name: 'Project guidance', brief: 'Write for the whole project.' })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    expect(waiting.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const asked = yield* relay(journal, waiting, actKey('project-direction'), { _tag: 'Accept', proposal: key })
    expect(asked.state.acts.get(actKey('project-direction'))?.phase).toEqual({ _tag: 'Asked' })
    expect(asked.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* accept(journal, asked.state.read, actKey('project-direction'))
    expect(accepted.state.proposals.get(key)?.phase).toMatchObject({ _tag: 'Accepted', number: 1 })
    // A direction proposal needs no Project.apply; its acceptance is the guidance itself.
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([['Proposal', 'accept']])
    expect(acceptedDirections(accepted.state, journalGuidance(journal).snapshot()).map(({ value: versioned }) => String(versioned.name)))
      .toContain('Project guidance')
    yield* folded(journal, accepted.state)
  }))),
))

test('a relayed accept applies a responsibility edit on the owner’s yes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:host-responsibility')
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Responsibility', role: host.key, icon: host.icon,
      summary: { lead: 'Guide the whole project', points: ['Owns the project guidance.'] }, introduction: 'Read the project and its evidence.',
      duties: ['Guide the work to its direction.'] })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    const asked = yield* relay(journal, waiting, actKey('responsibility'), { _tag: 'Accept', proposal: key })
    expect(asked.state.acts.get(actKey('responsibility'))?.phase).toEqual({ _tag: 'Asked' })
    expect(asked.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* accept(journal, asked.state.read, actKey('responsibility'))
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    const responsibility = responsibilityOf(accepted.state, host.key)
    expect(Number(responsibility?.number)).toBe(2)
    expect(String(responsibility?.value.summary.lead)).toBe('Guide the whole project')
    expect(responsibility?.value.summary.points.map(String)).toEqual(['Owns the project guidance.'])
    yield* folded(journal, accepted.state)
  }))),
))

test('a relayed accept adds a new work role on the owner’s yes', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:writer')
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Role', name: 'Writer', icon: 'https://example.test/roles/writer.svg', summary: { lead: 'Write results', points: ['The role owns its output.'] },
      introduction: 'Read the brief and the direction.', duties: ['Write the assigned result.'] })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    const asked = yield* relay(journal, waiting, actKey('new-role'), { _tag: 'Accept', proposal: key })
    expect(asked.state.acts.get(actKey('new-role'))?.phase).toEqual({ _tag: 'Asked' })
    expect(asked.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* accept(journal, asked.state.read, actKey('new-role'))
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    const added = roleOf(accepted.state.roles, RoleKey.make('role:writer'))
    expect(added).toMatchObject({ name: 'Writer' })
    expect(Number(responsibilityOf(accepted.state, RoleKey.make('role:writer'))?.number)).toBe(1)
    yield* folded(journal, accepted.state)
  }))),
))

test('a waiting proposal hides its own accept and remove while the host’s accept ask is open', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const key = ProposalKey.make('proposal:relayed-writer')
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Role', name: 'Writer', icon: 'https://example.test/roles/writer.svg', summary: { lead: 'Write results', points: ['The role owns its output.'] },
      introduction: 'Read the brief and the direction.', duties: ['Write the assigned result.'] })
    const waiting = yield* waitingOnboarding(journal, state, key, value)
    const moves = (project: Project) => {
      const proposal = project.proposals.get(key)
      if (!proposal) throw new Error('Missing proposal')
      return proposalMoves(project, proposal).map(({ move }) => move)
    }
    expect(moves(waiting)).toEqual(['sendBack', 'accept', 'remove'])
    // The host's ask is the owner's one accept control; the card keeps only the send back form.
    const asked = yield* relay(journal, waiting, actKey('writer-ask'), { _tag: 'Accept', proposal: key })
    expect(moves(asked.state)).toEqual(['sendBack'])
    // Declining the ask brings the card's own accept and remove back.
    const declined = yield* decline(journal, asked.state.read, actKey('writer-ask'))
    expect(moves(declined.state)).toEqual(['sendBack', 'accept', 'remove'])
    yield* folded(journal, declined.state)
  }))),
))

test('the relayed acceptance of a staffing fix applies the plan and the task fix', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const firstRaise = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const firstAssess = (yield* assess(journal, firstRaise, 'Staff')).state
    // One staff miss earns the automatic retry; the second miss needs a stronger model.
    const retried = (yield* relay(journal, firstAssess, actKey('retry'), { _tag: 'TryAgain', task: taskKey })).state
    expect(retried.tasks.get(taskKey)).toMatchObject({ automaticRetry: { _tag: 'Used' }, phase: { _tag: 'Sent' } })
    // One task-level bit; the Sent phase does not copy it.
    expect('automaticRetry' in retried.tasks.get(taskKey)!.phase).toBe(false)
    const secondRaise = yield* raiseAgain(journal, retried)
    const assessed = (yield* assess(journal, secondRaise, 'Staff')).state
    const value = staffingFix(assessed)
    const waiting = yield* waitingProposal(journal, assessed, value)
    expect(waiting.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    const previous = staffingVersion(assessed)
    if (previous?.value._tag !== 'Staffing') throw new Error('Expected accepted staffing')
    const asked = yield* relay(journal, waiting, actKey('staffing-accept'), { _tag: 'Accept', proposal: proposalKey })
    expect(asked.state.acts.get(actKey('staffing-accept'))?.phase).toEqual({ _tag: 'Asked' })
    expect(asked.state.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    expect(asked.state.tasks.get(taskKey)?.phase._tag).toBe('Raised')
    // The previous-model session ends before the owner’s yes.
    const host = binding(asked.state)
    const ended = (yield* observeSession(journal, asked.state, host.key, 'Ended')).state
    const accepted = yield* accept(journal, ended.read, actKey('staffing-accept'))
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([
      ['Proposal', 'accept'], ['Project', 'apply'], ['Task', 'applyFix'],
    ])
    const staffing = staffingVersion(accepted.state)
    if (staffing?.value._tag !== 'Staffing')
      throw new Error('Expected the applied staffing')
    expect(Number(staffing.number)).toBe(Number(previous.number) + 1)
    expect([...staffing.value.staff.values()].flatMap((row) => row._tag === 'Staff' ? [String(row.model)] : [])).toContain('stronger')
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Sent' })
    expect(accepted.state.acts.get(actKey('staffing-accept'))?.phase).toMatchObject({ in: accepted.following[0]?.number })
    yield* folded(journal, accepted.state)
  }))),
))

test('a host withdrawal reads as the host’s withdrawal, not the owner’s decline', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const host = binding(state)
    const asked = yield* relay(journal, state, actKey('withdraw-words'), dropMove(foundNow))
    const withdrawn = yield* withdraw(journal, asked.state, actKey('withdraw-words'), 'The words became moot.')
    const act = withdrawn.state.acts.get(actKey('withdraw-words'))!
    expect(act.phase).toEqual({ _tag: 'Declined', why: why('The words became moot.'),
      by: { _tag: 'Session', key: host.key } })
    expect(relayedActWords(withdrawn.state, act)).toContain(
      `Withdrawn by ${staff.name} (${host.key}): The words became moot.`)
    expect(sessionUpdateWords(withdrawn.state, host, withdrawn.event)).toContain('Withdrawn by')
    expect(projectTaskWords(withdrawn.state, withdrawn.state.tasks.get(taskKey)!)).toContain('Withdrawn by')
    const second = yield* relay(journal, withdrawn.state, actKey('decline-words'), dropMove(foundNow))
    const declined = yield* decline(journal, second.state.read, actKey('decline-words'), 'Finish it first.')
    const declinedAct = declined.state.acts.get(actKey('decline-words'))!
    expect(declinedAct.phase).toEqual({ _tag: 'Declined', why: why('Finish it first.'), by: { _tag: 'Human' } })
    expect(relayedActWords(declined.state, declinedAct)).toContain('Declined: Finish it first.')
    expect(relayedActWords(declined.state, declinedAct)).not.toContain('Withdrawn by')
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
    const asked = yield* relay(journal, state, actKey('drop-request'), dropMove())
    const accepted = yield* accept(journal, asked.state.read, actKey('drop-request'))
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Requested', work: { _tag: 'Attempt' },
    })
  }))),
))

test('a drop yes records the ordinary request and a no leaves the task', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const asked = yield* relay(journal, state, actKey('drop-yes'), dropMove(foundNow))
    const accepted = yield* accept(journal, asked.state.read, actKey('drop-yes'))
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Requested' })
    expect(accepted.state.acts.get(actKey('drop-yes'))?.phase).toMatchObject({ _tag: 'Applied' })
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
      input: { subject: { _tag: 'Fix', task: taskKey }, risk: { _tag: 'Risky', why: 'It changes the direction beyond a scoped addition.' }, value: direction } }, byPipeline)
    expect(submitted.state.proposals.get(proposalKey)?.phase._tag).toBe('Reviewing')
    const refused = yield* Effect.result(relay(journal, submitted.state, actKey('bad-sendback'),
      { _tag: 'SendBack', proposal: proposalKey, why: why('No.') }))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(submitted.state.read)).toEqual([])
  }))),
))

test('an ask to drop a Done task is refused at relay with the phase reason', () => withJournal((path) =>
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

test('an ask to split a Working task is refused at relay with the phase reason', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const workingState = (yield* working(journal)).state
    const refused = yield* Effect.result(relay(journal, workingState, actKey('split-working'),
      { _tag: 'Split', task: taskKey, partition: { why: why('One part.'), reviewFit: why('One review.'), parts: [
        { task: TaskKey.make('task:split-a'), name: Name.make('Part A'), summary: Summary.make({ lead: Words.make('Do part A.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Do part A.'),
          stage: Name.make('Write'), reviewer: RoleKey.make('role:pipeline'), order: { _tag: 'Independent' }, why: why('Fits one attempt.'), labels: [], artifact: { _tag: 'None' as const } },
      ] }, risk: risky('A split changes the tree.') }))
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

test('a judged split is asked and applies only on the owner’s yes', () => withJournal((path) =>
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
    const asked = yield* relay(journal, raised, actKey('split'), { _tag: 'Split', task: taskKey, partition },
      { judged: risky('A split changes the tree.') })
    expect(asked.state.tasks.get(taskKey)?.phase._tag).toBe('Raised')
    expect(asked.following).toEqual([])
    expect(asked.state.acts.get(actKey('split'))?.phase).toEqual({ _tag: 'Asked' })
    const accepted = yield* accept(journal, asked.state.read, actKey('split'))
    expect(accepted.following.map(({ line, move }) => [line, move])).toEqual([['Task', 'split'], ['Task', 'open'], ['Task', 'open']])
    expect(accepted.state.tasks.get(taskKey)?.phase._tag).toBe('Split')
    expect(accepted.state.tasks.has(TaskKey.make('task:part-a'))).toBe(true)
  }))),
))

test('a decline records the owner’s reason and applies nothing', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const asked = yield* relay(journal, state, actKey('drop'), dropMove(foundNow))
    const declined = yield* decline(journal, asked.state.read, actKey('drop'), 'Finish it first.')
    expect(declined.state.acts.get(actKey('drop'))?.phase).toEqual({ _tag: 'Declined', why: why('Finish it first.'), by: { _tag: 'Human' } })
    expect(declined.state.tasks.get(taskKey)?.phase._tag).toBe('Working')
    expect(declined.following).toEqual([])
  }))),
))

test('a stale ask stays Asked, refuses the yes, and the host may withdraw it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const raised = yield* raiseAfterReview(journal, (yield* working(journal)).state)
    const asked = yield* relay(journal, raised, actKey('stale'), dropMove(foundNow))
    const changed = (yield* assess(journal, asked.state, 'Staff')).state
    const stale = yield* Effect.result(accept(journal, changed.read, actKey('stale')))
    expect(code(stale)).toBe('Stale')
    expect(changed.acts.get(actKey('stale'))?.phase).toEqual({ _tag: 'Asked' })
    expect(yield* journal.eventsAfter(changed.read)).toEqual([])
    const withdrawn = yield* withdraw(journal, changed, actKey('stale'))
    expect(withdrawn.state.acts.get(actKey('stale'))?.phase).toMatchObject({ _tag: 'Declined', by: { _tag: 'Session', key: binding(changed).key } })
  }))),
))

test('duplicate keys and a second ask for the same move are refused', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const move = dropMove(foundNow)
    const asked = yield* relay(journal, state, actKey('one'), move)
    const duplicate = yield* Effect.result(relay(journal, asked.state, actKey('one'), move))
    expect(code(duplicate)).toBe('Stale')
    const second = yield* Effect.result(relay(journal, asked.state, actKey('two'), move))
    expect(code(second)).toBe('WrongMove')
    expect((second as { failure: { why: string } }).failure.why).toContain('act:one')
    expect(yield* journal.eventsAfter(asked.state.read)).toEqual([])
  }))),
))

test('only the bound host relays and only the owner accepts or declines', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const move = dropMove(foundNow)
    const byOwner = yield* Effect.result(ownerInput(journal, { read: state.read, line: 'Act', key: actKey('forged'),
      move: 'relay', input: { words: words('I said so.'), move } }))
    expect(code(byOwner)).toBe('WrongActor')
    const asked = yield* relay(journal, state, actKey('guarded'), move)
    const byStaff = yield* Effect.result(staffInput(journal, { read: asked.state.read, line: 'Act', key: actKey('guarded'),
      move: 'accept', input: {} }))
    expect(code(byStaff)).toBe('WrongActor')
    expect(yield* journal.eventsAfter(asked.state.read)).toEqual([])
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
    const relayed = yield* projectActCommand(journal, 'relay', undefined, state.read,
      Bun.YAML.stringify({ key: actKey('cli-take'), words: 'Take it as is.',
        move: { _tag: 'TakeAsIs', task: taskKey, why: why('The report is enough.') } })).pipe(asHost)
    expect(relayed.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done' })
    expect(relayed.state.acts.get(actKey('cli-take'))?.phase).toMatchObject({ _tag: 'Applied' })
  }))),
))

test('the CLI refuses the removed Start act', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state)
    const asHost = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(
      Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: binding(active) } as const) }))
    const refused = yield* Effect.result(projectActCommand(journal, 'relay', undefined, active.read,
      Bun.YAML.stringify({ key: actKey('cli-start'), words: 'Start now.', move: { _tag: 'Start' } })).pipe(asHost))
    expect(code(refused)).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(active.read)).toEqual([])
  }))),
))

test('the shipped CLI accepts an asked act from the owner terminal', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const asked = yield* relay(journal, state, actKey('cli-owner'), dropMove(foundNow))
    const out: string[] = []
    const err: string[] = []
    const status = yield* Effect.promise(() => runProjectCli(['act', 'accept', actKey('cli-owner'), '--on=' + asked.state.read], {
      cwd: dirname(dirname(path)), env: {  }, isTTY: true,
      out: (line) => out.push(line), err: (line) => err.push(line),
    }))
    expect(status).toBe(0)
    expect(err).toEqual([])
    expect(out.join('\n')).toContain('Committed event')
    const reopened = yield* open(path, 'Read')
    const current = yield* readOpenProject(reopened)
    expect(current.acts.get(actKey('cli-owner'))?.phase).toMatchObject({ _tag: 'Applied' })
    expect(current.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Requested' })
  }))),
))

test('the page card and session updates show the words, move and risk', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const state = (yield* working(journal)).state
    const asked = yield* relay(journal, state, actKey('card'), dropMove(foundNow), { text: 'Drop it, please.' })
    const act = asked.state.acts.get(actKey('card'))!
    expect(actCardWords(asked.state, act).map(String).slice(0, 3)).toEqual([
      'Relayed act ' + actKey('card') + ' · Asked',
      'Relayed by ' + staff.name + ' (' + binding(asked.state).key + ')',
      'Words: Drop it, please.',
    ])
    expect(actCardWords(asked.state, act).map(String)).toContain('Risk: ' + askedWhy)
    expect(relayedActWords(asked.state, act)).toContain('Move: Drop task ' + taskKey)
    const updates = sessionUpdates(asked.state, binding(asked.state), yield* journal.eventsAfter(state.read), state.read)
    expect(updates.map((event) => [event.line, event.move])).toEqual([['Act', 'relay']])
    expect(sessionUpdateWords(asked.state, binding(asked.state), updates[0]!)).toContain('Words: Drop it, please.')
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    expect(page.current()?.acts.get(actKey('card'))).toEqual(act)
    const feed = yield* projectEvents(journal, state.read)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => feed.json())))).toEqual(asked.state)
    expect(nextStep(asked.state, asked.state.owner, [], asked.state.read)).toMatchObject({ for: 'Choose', subject: { _tag: 'Act' } })
    expect(projectTaskWords(asked.state, asked.state.tasks.get(taskKey)!)).toContain('Words: Drop it, please.')
  }))),
))
