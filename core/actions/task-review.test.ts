import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { projectBriefCommand, projectReportCommand, projectReviewCommand } from '../../adapters/cli/commands/project.ts'
import { waitOnProject, waitOnTaskReview } from '../../adapters/cli/commands/project.ts'
import { staffSessionOperations, type Sessions } from '../../adapters/live/staff-session.ts'
import { openPageProject, receiveProjectPayload } from '../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot, projectSubmission } from '../../adapters/web/project.ts'
import { create, host, open, ownerInput, pipeline, session, staff, staffInput, startSession, subscription, withJournal } from '../../src/store/project.probe.ts'
import { acceptStaffing, cliProposal, direction, evidence, minorRisk, settingsValue, stagesAndRelations } from '../../src/store/proposal.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { maker } from '../../src/store/staff-session.probe.ts'
import { activateTasks, artifactQuote, commandOutcomes, directionOutcome, draftFor, promptDirection, reportReview, resultInput, reviewAs, taskKey, taskLine, toWorking } from '../../src/store/task.probe.ts'
import { CommandOutcome, ContractText, Direction, Evidence, ProposalKey, Rationale, ReadPosition, RetryCount, Staff, StaffSessionKey, TaskKey, refuse, staffedIn, taskPromptCriteria, taskReviewCriteria, type LiveSession, type Of, type Project } from '../schema/project.ts'
import { journalGuidance, type Journal } from '../services/project.ts'
import { hostTaskGroups } from '../state/host-review.ts'
import { fold, readPosition } from '../state/project.ts'
import { Authority, submit, type AuthenticatedActor } from './project.ts'
import { assignProposalReview } from './proposal.ts'
import { observeSession, readOpenProject, startChild } from './staff-session.ts'
import { assignTaskReview } from './task-review.ts'
import { recordTaskCommands } from './task.ts'

const auth = (actor: AuthenticatedActor) => Effect.provideService(Authority, { actor: Effect.succeed(actor) })
const refused = (code: string) => ({ _tag: 'Failure', failure: { code } })
const rule = promptDirection.standards[0]!.rules[0]!
const report = (tag: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: [directionOutcome(promptDirection), { _tag: tag, criterion: rule, evidence: artifactQuote }], notes: [],
})
const assigned = (journal: Parameters<typeof toWorking>[0], retryLimit = 1) => Effect.gen(function* () {
  const working = yield* toWorking(journal, promptDirection, retryLimit === 1 ? undefined : settingsValue(retryLimit))
  const result = yield* staffInput(journal, resultInput(working.state.read))
  const entered = yield* commandOutcomes(journal, result.state.read)
  return yield* startChild(journal, entered.state, taskLine.key, session, 'Review')
})

test('review intake takes only facts from the current fresh child and gives feedback for the same attempt', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const first = (yield* assigned(journal)).state
    const child = reviewAs(first)
    const yaml = Bun.YAML.stringify(report('Breaks'))
    const intake = (actor: AuthenticatedActor, input = yaml) =>
      projectReviewCommand(journal, taskKey, first.read, input).pipe(auth(actor))
    expect((yield* waitOnProject(journal, Effect.succeed(session.key))).step).toEqual({ _tag: 'Awaiting' })
    expect((yield* waitOnTaskReview(journal, Effect.succeed(child))).task.key).toBe(taskKey)
    expect(yield* Effect.result(intake(staffAuthorityOf()))).toMatchObject(refused('WrongActor'))
    expect(yield* Effect.result(intake(child, Bun.YAML.stringify({ ...report(), move: 'next' }))))
      .toMatchObject(refused('InvalidInput'))
    expect(yield* Effect.result(intake(child, Bun.YAML.stringify({ ...report(), outcomes: [] }))))
      .toMatchObject(refused('InvalidEvidence'))
    expect(yield* journal.eventsAfter(first.read)).toEqual([])
    const back = yield* intake(child)
    expect(back.event.move).toBe('back')
    expect(back.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Working', attempt: { number: 1, feedback: { _tag: 'Review', breaks: [{ evidence: artifactQuote }] } },
    })
    expect(yield* projectBriefCommand(journal, taskKey).pipe(auth(staffAuthorityOf()))).toContain('Review feedback for Readable result')
    expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.retryCount).toBe(RetryCount.make(1))
    expect((yield* waitOnProject(journal, Effect.succeed(session.key))).step).toMatchObject({ _tag: 'Available', for: 'Report' })
    const result = yield* staffInput(journal, resultInput(back.state.read))
    const again = yield* commandOutcomes(journal, result.state.read)
    const second = (yield* startChild(journal, again.state, taskLine.key, session, 'Review')).state
    expect(yield* Effect.result(reportReview(journal, second, 'Holds', taskLine, child)))
      .toMatchObject(refused('RetiredSession'))
    expect(yield* journal.eventsAfter(second.read)).toEqual([])
    const raised = yield* reportReview(journal, second, 'Breaks')
    expect(raised.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason: 'Misses', evidence: [artifactQuote] } })
    expect((yield* waitOnProject(journal, Effect.succeed(session.key))).step)
      .toMatchObject({ _tag: 'Available', for: 'Assess', subject: { _tag: 'Task', task: { key: taskKey } } })
  })))))

test('a recorded command failure still returns work when every prompt holds', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const commandRule = Schema.decodeUnknownSync(CommandOutcome)({
      _tag: 'Breaks', criterion: { ...rule, verification: { _tag: 'Command', text: 'test -f output' } },
      evidence: { source: { _tag: 'None' }, observed: {
        _tag: 'CommandOutput', command: { _tag: 'Command', text: 'test -f output' }, exit: 1, stdout: '', stderr: 'missing',
      } },
    })
    const direction = Schema.decodeUnknownSync(Direction)({
      ...promptDirection,
      standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [commandRule.criterion, rule] })),
    })
    const working = yield* toWorking(journal, direction)
    const result = yield* staffInput(journal, resultInput(working.state.read))
    const entered = yield* recordTaskCommands(journal, taskLine.key, result.state.read, [commandRule])
    const child = yield* startChild(journal, entered.state, taskLine.key, session, 'Review')
    const back = yield* reportReview(journal, child.state, 'Holds')
    expect(back.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Working', attempt: { feedback: { _tag: 'Review', breaks: [commandRule] } },
    })
  })))))

test('evidence pairs one source with one observed quote or command output', () => {
  expect(Schema.decodeUnknownResult(Evidence)({
    _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7',
  })._tag).toBe('Failure')
  expect(Schema.decodeUnknownResult(Evidence)({
    source: { _tag: 'None' }, observed: { _tag: 'Quote', file: 'output', lines: { first: 1, last: 1 }, text: '7' },
  })._tag).toBe('Success')
})

test('a command outcome is this review’s own capture, never a part’s', () => {
  const command = { ...rule, verification: { _tag: 'Command' as const, text: 'test -f output' } }
  const part = {
    source: { _tag: 'Part' as const, task: taskKey, doneIn: 1 },
    observed: { _tag: 'CommandOutput' as const, command: { _tag: 'Command' as const, text: 'test -f output' }, exit: 0, stdout: '', stderr: '' },
  }
  expect(Schema.decodeUnknownResult(CommandOutcome)({ _tag: 'Holds', criterion: command, evidence: part })._tag)
    .toBe('Failure')
})

for (const sample of ['known', 'changed', 'new'] as const) test('breaks in the reviewed file — ' + sample, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const pinned = {
      ...rule, knownBreaks: sample === 'new' ? [] : [{ _tag: 'Quote' as const, file: 'output', lines: { first: 1, last: 1 }, text: '7' }],
    }
    const direction = Schema.decodeUnknownSync(Direction)({
      ...promptDirection, standards: promptDirection.standards.map((standard) => ({ ...standard, rules: [pinned] })),
    })
    const working = yield* toWorking(journal, direction)
    const result = yield* staffInput(journal, { read: working.state.read, ...taskLine, move: 'next', input: {
      attempt: 1, answer: 'Result', files: [{
        path: 'output', image: { _tag: 'Present', contents: '7\n8' },
        changed: [{ first: sample === 'changed' ? 1 : 2, last: sample === 'changed' ? 1 : 2 }],
      }],
    } })
    const entered = yield* commandOutcomes(journal, result.state.read)
    const child = (yield* startChild(journal, entered.state, taskLine.key, session, 'Review')).state
    const broken = { _tag: 'Breaks', criterion: pinned, evidence: artifactQuote }
    const findings = { outcomes: [directionOutcome(direction), broken], notes: [] }
    const final = yield* projectReviewCommand(journal, taskKey, child.read, Bun.YAML.stringify(findings)).pipe(auth(reviewAs(child)))
    const phase = final.state.tasks.get(taskKey)?.phase
    if (sample === 'known') {
      expect(phase).toMatchObject({ _tag: 'Done', outcomes: findings.outcomes })
      expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.phase).toEqual(phase)
      expect(yield* projectBriefCommand(journal, taskKey).pipe(auth(ownerAuthority))).toContain(rule.name + ': Breaks')
    } else {
      expect(phase).toMatchObject({ _tag: 'Working', attempt: { feedback: { _tag: 'Review', breaks: [broken] } } })
    }
  })))))

for (const reason of ['Tries', 'NoRule'] as const) test('review may raise ' + reason + ' with checked evidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    // A zero retry limit accepted before the attempt is the value that attempt keeps.
    const project = (yield* assigned(journal, 0)).state
    const findings = { ...report('Breaks'),
      notes: reason === 'NoRule' ? [{ text: 'The material is missing context.', evidence: artifactQuote }] : [],
    }
    const result = yield* projectReviewCommand(journal, taskKey, project.read, Bun.YAML.stringify(findings))
      .pipe(auth(reviewAs(project)))
    expect(result.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason, evidence: [artifactQuote] } })
  })))))

for (const reason of ['WrongTask', 'TooBig'] as const) test('work raises ' + reason + ' with evidence, then stops', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const start = (yield* toWorking(journal)).state
    const send = (input: unknown, actor = staffAuthorityOf()) =>
      projectReportCommand(journal, taskKey, start.read, Bun.YAML.stringify(input)).pipe(auth(actor))
    expect(yield* Effect.result(send({ attempt: 1, reason, evidence: [] }))).toMatchObject(refused('InvalidInput'))
    expect(yield* Effect.result(send({ attempt: 1, reason, evidence: artifactQuote }))).toMatchObject(refused('InvalidInput'))
    expect(yield* Effect.result(send({ attempt: 2, reason, evidence: [artifactQuote] }))).toMatchObject(refused('Stale'))
    expect(yield* Effect.result(send({ attempt: 1, reason, evidence: [artifactQuote] },
      { _tag: 'Staff', session: { ...session, key: StaffSessionKey.make('session:retired') } }))).toMatchObject(refused('RetiredSession'))
    expect(yield* Effect.result(send({ attempt: 1, reason, evidence: [artifactQuote] }, ownerAuthority)))
      .toMatchObject(refused('WrongActor'))
    expect(yield* journal.eventsAfter(start.read)).toEqual([])
    const evidence = [artifactQuote, {
      ...artifactQuote, observed: { ...artifactQuote.observed, file: 'brief.md', text: 'Missing prerequisite' },
    }]
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify({ read: start.read, ...taskLine, move: 'raise',
        input: { attempt: 1, reason, evidence } }),
    })).pipe(auth(staffAuthorityOf()))
    expect(response.status).toBe(200)
    const feed = yield* projectEvents(journal, readPosition(page.current()))
    const project = Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => feed.json())))
    expect(project?.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Raised', cause: { _tag: 'Work', reason, evidence } })
    const words = yield* projectBriefCommand(journal, taskKey).pipe(auth(ownerAuthority))
    expect(words).toContain('Reason: ' + reason)
    expect(words).toContain('output:1–1 7')
    expect(words).toContain('brief.md:1–1 Missing prerequisite')
    expect(yield* Effect.result(send({ attempt: 1, reason, evidence: [artifactQuote] }))).toMatchObject(refused('Stale'))
  })))))

test('two schedulers open only one fresh child and the waiting phase survives a provider failure', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const other = yield* open(path)
    const working = yield* toWorking(journal, promptDirection)
    const result = yield* staffInput(journal, resultInput(working.state.read))
    const entered = (yield* commandOutcomes(journal, result.state.read)).state
    let calls = 0
    let cleaned = false
    const provider: Sessions = {
      stop: () => Effect.void,
      reconcile: () => Effect.sync(() => { if (calls === 1) cleaned = true }),
      launch: () => Effect.succeed(session.address._tag === 'Pane' ? session.address : null),
      observe: () => Effect.succeed('Running'),
      watch: () => Effect.succeed('Unavailable'),
      answer: () => Effect.succeed('Unavailable'),
      child: (_live, _staff, _line, work) => Effect.gen(function* () {
        calls++
        expect(work._tag).toBe('Review')
        if (calls === 1) return yield* Effect.fail(refuse('Unavailable', Rationale.make('The fresh child failed to open.')))
      }),
    }
    const tryChild = (store: typeof journal) => staffSessionOperations(dirname(dirname(path)), store, provider)
      .child(session.key, taskLine.key, 'Review', staffedIn(entered))
    expect(yield* Effect.result(tryChild(journal))).toMatchObject(refused('Unavailable'))
    expect(cleaned).toBe(true)
    expect(yield* journal.eventsAfter(entered.read)).toEqual([])
    const contenders = yield* Effect.all([Effect.result(tryChild(journal)), Effect.result(tryChild(other))], { concurrency: 'unbounded' })
    expect(contenders.filter(Result.isSuccess)).toHaveLength(1)
    expect(calls).toBe(2)
    expect((yield* readOpenProject(journal)).tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor: { key: session.key } },
    })
  })))))

const recheckParent = TaskKey.make('task:sample')
const recheckOther = TaskKey.make('task:other')
const recheckFirst = TaskKey.make('task:first')
const recheckPeer = TaskKey.make('task:first-peer')
const contractDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  ...stagesAndRelations(direction, [{ name: 'Write', role: host.key }]),
  standards: [],
})
const groupDirection = Schema.decodeUnknownSync(Direction)({
  ...direction,
  ...stagesAndRelations(direction, [
    { name: 'Write', role: host.key },
    { name: 'Queue write', role: host.key, reviewer: maker.key },
  ]),
  standards: [],
})
const recheckPart = (key: string) => ({
  task: TaskKey.make('task:' + key),
  name: 'Part ' + key,
  summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.',
  reviewer: 'role:pipeline',
  labels: [],
  artifact: { _tag: 'None' as const },
  stage: 'Write',
  order: { _tag: 'Parallel' as const },
  why: 'This part runs beside its sibling under the parent’s contract.',
})
const contractPromises = (version: string) => [
  ContractText.make(`${version}: the earlier part supplies its result to the later part before integration.`),
  ContractText.make(`${version}: the later part reports the integrated change to the parent review.`),
]
const openRecheckParent = (journal: Journal, project: Project, key = recheckParent, suffix = '', reviewer = pipeline) =>
  Effect.gen(function* () {
    const { key: draftKey, ...draft } = draftFor(project, key, host, reviewer)
    return (yield* ownerInput(journal, {
      line: 'Task', key: draftKey, read: project.read, move: 'open',
      input: {
        _tag: 'Partition', ...draft,
        partition: {
          why: 'Run the independent parts together.',
          reviewFit: 'The handoff fits one review.',
          parts: [recheckPart('first' + suffix), recheckPart('second' + suffix)].map((item) => ({
            ...item, stage: draft.stage, reviewer: draft.reviewer,
          })),
        },
      },
    })).state
  })
const pendingContractProposal = (
  journal: Journal, project: Project, proposal: Of<typeof ProposalKey>, parent = recheckParent,
) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: proposal } as const
  const value = { _tag: 'Contract' as const, promises: contractPromises(String(proposal)), basis: { _tag: 'None' as const } }
  const subject = { _tag: 'Contract' as const, parent }
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: { subject, previous: { _tag: 'None' }, value },
  }, { _tag: 'Staff' as const, session })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value } },
    { _tag: 'Staff' as const, session })
  const record = submitted.state.proposals.get(proposal)
  if (!record) throw new Error('Missing contract proposal')
  return (yield* assignProposalReview(journal, record, session, submitted.state.read)).state
})
const acceptContractProposal = (journal: Journal, project: Project, proposal: Of<typeof ProposalKey>) => {
  const phase = project.proposals.get(proposal)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
    throw new Error('Expected the contract review')
  return cliProposal(journal, project, {
    read: project.read, line: 'Proposal', key: proposal, move: 'review',
    input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review' as const, session, line: 'Proposal', key: proposal, queuedIn: phase.assignment.queuedIn })
}
const approveContract = (journal: Journal, project: Project, key: string, parent = recheckParent) => Effect.gen(function* () {
  const proposal = ProposalKey.make('proposal:' + key)
  const pending = yield* pendingContractProposal(journal, project, proposal, parent)
  return (yield* acceptContractProposal(journal, pending, proposal)).state
})
const finishContractPart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live = session) => Effect.gen(function* () {
  let state = (yield* staffInput(journal, { line: 'Task', key, read: project.read, move: 'next', input: {} })).state
  state = (yield* staffInput(journal, {
    line: 'Task', key, read: state.read, move: 'next',
    input: {
      attempt: 1, answer: 'Checked result',
      files: [{
        path: 'first.txt',
        image: { _tag: 'Present' as const, contents: '7\n8' },
        changed: [{ first: 1, last: 1 }],
      }],
    },
  })).state
  state = (yield* recordTaskCommands(journal, key, state.read, [])).state
  const child = yield* startChild(journal, state, key, live, 'Review')
  return (yield* submit(journal, {
    line: 'Task', key, read: child.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
  }).pipe(auth(reviewAs(child.state, { line: 'Task', key })))).state
})
const quoteReviewFacts = (project: Project, key: Of<typeof TaskKey>) => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  return {
    outcomes: taskPromptCriteria(project, task).map((criterion) => ({
      _tag: 'Holds' as const,
      criterion,
      evidence: {
        source: { _tag: 'None' as const },
        observed: { _tag: 'Quote' as const, file: 'first.txt', text: '7', lines: { first: 1, last: 1 } },
      },
    })),
    notes: [],
  }
}

test('submitting valid review facts for a dispatched replacement recheck completes the task to Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    let state = yield* activateTasks(journal, opened.state, contractDirection)
    state = yield* openRecheckParent(journal, state)
    state = yield* approveContract(journal, state, 'v1')
    state = yield* finishContractPart(journal, state, recheckFirst)
    state = yield* approveContract(journal, state, 'v2')
    state = (yield* recordTaskCommands(journal, recheckFirst, state.read, [])).state
    state = (yield* startChild(journal, state, recheckFirst, session, 'Review')).state
    state = yield* approveContract(journal, state, 'v3')
    state = (yield* recordTaskCommands(journal, recheckFirst, state.read, [])).state
    state = (yield* startChild(journal, state, recheckFirst, session, 'Review')).state
    const done = yield* submit(journal, {
      read: state.read, line: 'Task', key: recheckFirst, move: 'review',
      input: { findings: quoteReviewFacts(state, recheckFirst) },
    }).pipe(auth(reviewAs(state, { line: 'Task', key: recheckFirst })))
    expect(done.state.tasks.get(recheckFirst)?.phase._tag).toBe('Done')
    expect((yield* readOpenProject(journal)).tasks.get(recheckFirst)?.phase._tag).toBe('Done')
  })))))

test('when a superseding contract applies to one member of an assigned review group, only that member receives Task.recheck while the unaffected peer retains its review basis in hostTaskGroups', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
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
    const opened = yield* create(journal, [maker], hostStaff)
    const staffed = yield* acceptStaffing(journal, opened.state, {
      staff: new Map([[hostStaff.key, hostStaff], [queueStaff.key, queueStaff], [pipelineStaff.key, pipelineStaff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    })
    let state = yield* activateTasks(journal, staffed, groupDirection)
    const live = state.sessions.get(session.key)
    if (live?._tag !== 'Live') throw new Error('Expected the live host session')
    state = yield* openRecheckParent(journal, state, recheckParent, '', maker)
    state = yield* openRecheckParent(journal, state, recheckOther, '-peer', maker)
    state = yield* approveContract(journal, state, 'v1')
    state = yield* approveContract(journal, state, 'peer-v1', recheckOther)
    state = yield* finishContractPart(journal, state, recheckFirst, live)
    state = yield* finishContractPart(journal, state, recheckPeer, live)
    state = yield* approveContract(journal, state, 'v2')
    state = yield* approveContract(journal, state, 'peer-v2', recheckOther)
    state = (yield* recordTaskCommands(journal, recheckFirst, state.read, [])).state
    state = (yield* recordTaskCommands(journal, recheckPeer, state.read, [])).state
    state = (yield* startChild(journal, state, recheckFirst, live, 'Review')).state
    const group = state.tasks.get(recheckFirst)?.phase
    const grouped = state.tasks.get(recheckPeer)?.phase
    if (group?._tag !== 'Reviewing' || group.assignment._tag !== 'Assigned' ||
        grouped?._tag !== 'Reviewing' || grouped.assignment._tag !== 'Assigned' ||
        group.assignment.queuedIn !== grouped.assignment.queuedIn)
      throw new Error('Expected the grouped review')
    const peerBasis = grouped.basis
    const v3 = ProposalKey.make('proposal:v3')
    state = yield* pendingContractProposal(journal, state, v3)
    const committed = yield* acceptContractProposal(journal, state, v3)
    const rechecks = committed.following.filter((event) => event.line === 'Task' && event.move === 'recheck')
    expect(rechecks.map(({ key }) => key)).toEqual([recheckFirst])
    expect(committed.state.tasks.get(recheckFirst)?.phase).toMatchObject({
      _tag: 'ReadyToReview', basis: { _tag: 'Recheck' },
    })
    expect(committed.state.tasks.get(recheckPeer)?.phase).toMatchObject({
      _tag: 'Reviewing', basis: peerBasis, assignment: { _tag: 'Waiting', queuedIn: group.assignment.queuedIn },
    })
    expect(hostTaskGroups(committed.state).some(({ head, position, members }) =>
      head.key === recheckPeer && position === group.assignment.queuedIn &&
      members.map(({ key }) => key).join(',') === recheckPeer)).toBe(true)
    expect(committed.state.sessions.get(session.key)?._tag).toBe('Live')
  })))))

const stopGroupHostStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, roles: [host.key], subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [host.key] },
})
const stopGroupQueueStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:queue', roles: [maker.key], subagents: { _tag: 'None' },
})
const stopGroupPipelineStaff = Schema.decodeUnknownSync(Staff)({
  ...staff, key: 'staff:pipeline', roles: [pipeline.key],
  subagents: { _tag: 'Present', count: 1, model: staff.model, roles: [pipeline.key] },
})
const stopGroupDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, [1, 2, 3, 4].map((index) => ({
    name: 'Stage ' + index, role: host.key, reviewer: maker.key,
  }))),
})
const stopLine = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const stopGroupPartition = (parts: readonly Of<typeof TaskKey>[], project: Project, parent: Of<typeof TaskKey>) => {
  const { key: ignored, ...draft } = draftFor(project, parent, host, maker)
  return {
    ...draft, _tag: 'Partition' as const,
    partition: {
      why: 'Place the work with the staff who do it.', reviewFit: 'The result fits one review.',
      parts: parts.map((task) => ({
        task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
        brief: 'Complete the part.', reviewer: draft.reviewer, labels: [],
        artifact: { _tag: 'None' as const }, stage: 'Stage 1',
        order: { _tag: 'Independent' as const }, why: 'This part fits one attempt.',
      })),
    },
  }
}

const queueStopGroupTask = (journal: Journal, project: Project, key: Of<typeof TaskKey>, live: LiveSession) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { read: project.read, ...stopLine(key), move: 'next', input: {} }, live)).state
    state = (yield* staffInput(journal, { read: state.read, ...stopLine(key), move: 'next', input: {
      attempt: 1, answer: 'Result',
      files: [{ path: key + '.txt', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    } }, live)).state
    return (yield* recordTaskCommands(journal, key, state.read, [])).state
  })

const stopGroupFacts = (project: Project, key: Of<typeof TaskKey>, file = key + '.txt') => {
  const task = project.tasks.get(key)
  if (!task) throw new Error('Missing reviewed task')
  const evidence = {
    source: { _tag: 'None' as const },
    observed: { _tag: 'Quote' as const, file, lines: { first: 1, last: 1 }, text: '7' },
  }
  return {
    outcomes: taskReviewCriteria(project, task).map((criterion) => ({
      _tag: 'Holds' as const, criterion, evidence,
    })),
    notes: [],
  }
}

const pendingGroupHeadStop = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const created = yield* create(journal, [maker], stopGroupHostStaff)
  const staffed = yield* acceptStaffing(journal, created.state, {
    staff: new Map([
      [stopGroupHostStaff.key, stopGroupHostStaff],
      [stopGroupQueueStaff.key, stopGroupQueueStaff],
      [stopGroupPipelineStaff.key, stopGroupPipelineStaff],
    ]),
    subscriptions: new Map([[subscription.key, subscription]]),
  })
  const base = yield* activateTasks(journal, staffed, stopGroupDirection)
  const live = base.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Missing bound host session')
  const a = TaskKey.make('task:stop-a')
  const b = TaskKey.make('task:stop-b')
  const childA = TaskKey.make('task:stop-child-a')
  const childB = TaskKey.make('task:stop-child-b')
  const pa = yield* ownerInput(journal, { ...stopLine(a), read: base.read, move: 'open', input: stopGroupPartition([childA], base, a) })
  const pb = yield* ownerInput(journal, { ...stopLine(b), read: pa.state.read, move: 'open', input: stopGroupPartition([childB], pa.state, b) })
  let state = yield* queueStopGroupTask(journal, pb.state, childA, live)
  state = yield* queueStopGroupTask(journal, state, childB, live)
  state = (yield* startChild(journal, state, childA, live, 'Review')).state
  const childHead = state.tasks.get(childA)?.phase
  if (childHead?._tag !== 'Reviewing' || childHead.assignment._tag !== 'Assigned') throw new Error('Missing child group assignment')
  state = (yield* submit(journal, {
    read: state.read, ...stopLine(childA), move: 'review',
    input: { members: [{ task: childA, findings: stopGroupFacts(state, childA) }, { task: childB, findings: stopGroupFacts(state, childB) }] },
  }).pipe(auth({ _tag: 'Review', session: live, ...stopLine(childA), queuedIn: childHead.assignment.queuedIn }))).state
  state = (yield* startChild(journal, state, a, live, 'Review')).state
  const head = state.tasks.get(a)?.phase
  if (head?._tag !== 'Reviewing' || head.assignment._tag !== 'Assigned') throw new Error('Expected the group head')
  const token = head.assignment.queuedIn
  const asked = yield* ownerInput(journal, {
    ...stopLine(a), read: state.read, move: 'drop', input: { why: 'No longer needed.' },
  })
  return { journal, live, a, b, token, read: asked.state.read }
})

test('a staff session cannot confirm a review stop without the review credential', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, a, token, read } = yield* pendingGroupHeadStop(path)
    const refusedStop = yield* Effect.result(submit(journal, {
      ...stopLine(a), read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } },
    }).pipe(auth({ _tag: 'Staff', session: live })))
    expect(refusedStop).toMatchObject(refused('RetiredSession'))
    expect(yield* journal.eventsAfter(read)).toEqual([])
  })))))

test('the group head’s review credential confirms a review stop while releasing its peer to the queue', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, a, b, token, read } = yield* pendingGroupHeadStop(path)
    const stopped = yield* submit(journal, {
      ...stopLine(a), read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } },
    }).pipe(auth({ _tag: 'Review', session: live, ...stopLine(a), queuedIn: token }))
    expect(stopped.state.tasks.get(a)?.phase._tag).toBe('Dropped')
    expect(stopped.state.tasks.get(b)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: token },
    })
    expect([stopped.event, ...stopped.following].map((event) =>
      [event.line, event.move, event.line === 'Task' ? event.key : undefined]))
      .toEqual([['Task', 'stopped', a], ['Task', 'release', b]])
    expect(Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot())))
      .toEqual(stopped.state)
  })))))

test('a peer released by a group head stop can be assigned to a fresh review session', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const { journal, live, a, b, token, read } = yield* pendingGroupHeadStop(path)
    const stopped = (yield* submit(journal, {
      ...stopLine(a), read, move: 'stopped',
      input: { _tag: 'Review', queuedIn: token, found: { _tag: 'None' } },
    }).pipe(auth({ _tag: 'Review', session: live, ...stopLine(a), queuedIn: token }))).state
    const ended = (yield* observeSession(journal, stopped, live.key, 'Ended')).state
    const replacement = { ...session, key: StaffSessionKey.make('session:stop-replacement') }
    const started = (yield* startSession(journal, ended, {
      key: replacement.key, staff: stopGroupHostStaff.key, address: replacement.address, staffedIn: staffedIn(stopped),
    })).state
    const current = started.sessions.get(replacement.key)
    if (current?._tag !== 'Live') throw new Error('Missing replacement host session')
    const assigned = (yield* assignTaskReview(journal, started, b, current)).state
    expect(assigned.tasks.get(b)?.phase).toMatchObject({
      _tag: 'Reviewing', assignment: { _tag: 'Assigned', actor: { key: replacement.key } },
    })
  })))))

const serialFirst = TaskKey.make('task:serial-first')
const serialSecond = TaskKey.make('task:serial-second')
const sharedFile = 'shared.txt'
const returnLine = (key: Of<typeof TaskKey>) => ({ line: 'Task', key } as const)

const serialReturnDirection = Schema.decodeUnknownSync(Direction)({
  ...promptDirection,
  ...stagesAndRelations(promptDirection, ['Write the first part', 'Finish the second part'].map((name) => ({ name, role: host.key }))),
})
const serialReturnPart = (task: Of<typeof TaskKey>, after: readonly Of<typeof TaskKey>[] = []) => ({
  task, name: task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
  brief: 'Complete the part.', reviewer: 'role:pipeline',
  labels: [], artifact: { _tag: 'None' as const }, stage: 'Write the first part',
  order: after.length
    ? { _tag: 'Serial' as const, after, needs: 'Result' as const }
    : { _tag: 'Independent' as const },
  why: 'This part fits one attempt.',
})
const serialFile = (contents: string, changed: number, path = sharedFile) => ({
  path, image: { _tag: 'Present' as const, contents }, changed: [{ first: changed, last: changed }],
})
const serialQuote = (line: number, contents: string, path = sharedFile) => ({
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: path, lines: { first: line, last: line }, text: contents },
})
const serialBegin = (journal: Journal, project: Project, key: Of<typeof TaskKey>) =>
  staffInput(journal, { ...returnLine(key), read: project.read, move: 'next', input: {} })
const serialAssigned = (journal: Journal, project: Project, key: Of<typeof TaskKey>) => {
  const phase = project.tasks.get(key)?.phase
  if (phase?._tag === 'Reviewing' && phase.assignment._tag === 'Assigned') return Effect.succeed(project)
  return Effect.map(startChild(journal, project, key, session, 'Review'), ({ state }) => state)
}
const serialReviewed = (journal: Journal, project: Project, key: Of<typeof TaskKey>, findings: unknown) =>
  submit(journal, { ...returnLine(key), read: project.read, move: 'review', input: { findings } })
    .pipe(auth(reviewAs(project, returnLine(key))))
const serialFacts = (project: Project, key: Of<typeof TaskKey>, cited: unknown, verdict: 'Holds' | 'Breaks' = 'Holds') => ({
  outcomes: taskReviewCriteria(project, project.tasks.get(key)!).map((criterion) => ({
    _tag: verdict, criterion, evidence: cited,
  })),
  notes: [],
})
const finishSerialPart = (
  journal: Journal, project: Project, key: Of<typeof TaskKey>, result: ReturnType<typeof serialFile>, cited: unknown,
) => Effect.gen(function* () {
  const phase = project.tasks.get(key)?.phase
  const working = phase?._tag === 'Working' ? project : (yield* serialBegin(journal, project, key)).state
  const current = working.tasks.get(key)?.phase
  if (current?._tag !== 'Working') throw new Error('Expected the part to be working')
  const written = yield* staffInput(journal, {
    ...returnLine(key), read: working.read, move: 'next',
    input: { attempt: current.attempt.number, answer: 'Checked result', files: [result] },
  })
  const ready = yield* recordTaskCommands(journal, key, written.state.read, [])
  const reviewer = yield* serialAssigned(journal, ready.state, key)
  return yield* serialReviewed(journal, reviewer, key, serialFacts(reviewer, key, cited))
})
const openSerialReturnParent = (journal: Journal) => Effect.gen(function* () {
  const active = yield* activateTasks(journal, (yield* create(journal)).state, serialReturnDirection)
  const { key, ...draft } = draftFor(active)
  return (yield* ownerInput(journal, {
    ...returnLine(key), read: active.read, move: 'open',
    input: {
      ...draft, _tag: 'Partition',
      partition: {
        why: 'Place the work with the staff who do it.',
        reviewFit: 'The result fits one review.',
        parts: [serialReturnPart(serialFirst), serialReturnPart(serialSecond, [serialFirst])],
      },
    },
  })).state
})
const serialParentReadyForReturn = (journal: Journal) => Effect.gen(function* () {
  const initial = yield* openSerialReturnParent(journal)
  const a = yield* finishSerialPart(journal, initial, serialFirst, serialFile('A1', 1, 'a.txt'), serialQuote(1, 'A1', 'a.txt'))
  const b = yield* finishSerialPart(journal, a.state, serialSecond, serialFile('B1\nONLYINPRIORRESULT', 1, 'b.txt'),
    serialQuote(1, 'B1', 'b.txt'))
  const reviewer = yield* serialAssigned(journal, b.state, taskKey)
  return { reviewer, doneIn: b.event.number }
})
const returnSerialSecond = (journal: Journal) => Effect.gen(function* () {
  const { reviewer, doneIn } = yield* serialParentReadyForReturn(journal)
  return yield* serialReviewed(journal, reviewer, taskKey, serialFacts(reviewer, taskKey,
    { ...serialQuote(1, 'B1', 'b.txt'), source: { _tag: 'Part', task: serialSecond, doneIn } }, 'Breaks'))
})

test('a parent review breaking on a part returns that part to Sent with its previous result', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const returned = yield* returnSerialSecond(journal)
    expect(returned.state.tasks.get(serialSecond)?.phase).toMatchObject({
      _tag: 'Sent',
      previous: { _tag: 'Present', result: { answer: 'Checked result', files: [{ path: 'b.txt' }] } },
    })
  })))))

test('picking up a returned part preserves its previous result in Working across journal reload', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const returned = yield* returnSerialSecond(journal)
    const picked = yield* serialBegin(journal, returned.state, serialSecond)
    expect(picked.state.tasks.get(serialSecond)?.phase).toMatchObject({
      _tag: 'Working',
      previous: { _tag: 'Present', result: { answer: 'Checked result', files: [{ path: 'b.txt' }] } },
    })
    const replayed = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
    expect(replayed).toEqual(picked.state)
  })))))

test('projectBriefCommand includes a returned Sent part’s prior file contents', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* returnSerialSecond(journal)
    expect(yield* projectBriefCommand(journal, serialSecond).pipe(auth(ownerAuthority)))
      .toContain('ONLYINPRIORRESULT')
  })))))

test('projectBriefCommand keeps a returned part’s prior file contents after pickup in Working', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const returned = yield* returnSerialSecond(journal)
    yield* serialBegin(journal, returned.state, serialSecond)
    expect(yield* projectBriefCommand(journal, serialSecond).pipe(auth(ownerAuthority)))
      .toContain('ONLYINPRIORRESULT')
  })))))

const brokenPromiseParentKey = TaskKey.make('task:broken-parent')
const brokenPromiseFirst = TaskKey.make('task:break-first')
const brokenPromiseSecond = TaskKey.make('task:break-second')
const brokenPromiseCite = {
  source: { _tag: 'None' as const },
  observed: { _tag: 'Quote' as const, file: 'break-second.txt', lines: { first: 1, last: 1 }, text: '7' },
}
const brokenPromiseDirection = Schema.decodeUnknownSync(Direction)({
  ...direction, standards: [],
  ...stagesAndRelations(direction, ['Plan the change', 'Make the change', 'Check the result'].map((name) => ({
    name, role: direction.stages[0]!.role,
  }))),
})
const finishBrokenPromisePart = (journal: Journal, project: Project, key: Of<typeof TaskKey>, filePath: string) =>
  Effect.gen(function* () {
    let state = (yield* staffInput(journal, { ...returnLine(key), read: project.read, move: 'next', input: {} })).state
    state = (yield* staffInput(journal, {
      ...returnLine(key), read: state.read, move: 'next',
      input: {
        attempt: 1, answer: 'Checked result',
        files: [{ path: filePath, image: { _tag: 'Present' as const, contents: '7\n8' }, changed: [{ first: 1, last: 1 }] }],
      },
    })).state
    state = (yield* recordTaskCommands(journal, key, state.read, [])).state
    const child = yield* startChild(journal, state, key, session, 'Review')
    return (yield* submit(journal, {
      ...returnLine(key), read: child.state.read, move: 'review', input: { findings: { outcomes: [], notes: [] } },
    }).pipe(auth(reviewAs(child.state, returnLine(key))))).state
  })
const brokenPromiseParentReviewReady = (journal: Journal) => Effect.gen(function* () {
  let state = yield* activateTasks(journal, (yield* create(journal)).state, brokenPromiseDirection)
  const { key, ...draft } = draftFor(state, brokenPromiseParentKey)
  state = (yield* ownerInput(journal, {
    ...returnLine(key), read: state.read, move: 'open',
    input: {
      _tag: 'Partition', ...draft,
      partition: {
        why: 'Run the independent parts together.', reviewFit: 'The handoff fits one review.',
        parts: [brokenPromiseFirst, brokenPromiseSecond].map((task) => ({
          task, name: 'Part ' + task, summary: { lead: 'Complete the part.', points: ['Complete the part.'] },
          brief: 'Complete the part.', reviewer: 'role:pipeline', labels: [], artifact: { _tag: 'None' as const },
          stage: 'Plan the change', order: { _tag: 'Parallel' as const },
          why: 'This part runs beside its sibling under the parent’s contract.',
        })),
      },
    },
  })).state
  const v1 = ProposalKey.make('proposal:contract-v1')
  const pending = yield* pendingContractProposal(journal, state, v1, brokenPromiseParentKey)
  state = (yield* acceptContractProposal(journal, pending, v1)).state
  state = yield* finishBrokenPromisePart(journal, state, brokenPromiseFirst, 'break-first.txt')
  state = yield* finishBrokenPromisePart(journal, state, brokenPromiseSecond, 'break-second.txt')
  if (state.tasks.get(brokenPromiseParentKey)?.phase._tag !== 'Reviewing')
    throw new Error('Expected the parent to reach Reviewing')
  const assignedReview = yield* startChild(journal, state, brokenPromiseParentKey, session, 'Review')
  const [firstPromise, secondPromise] = contractPromises(String(v1)) as [Of<typeof ContractText>, Of<typeof ContractText>]
  return { state: assignedReview.state, firstPromise, secondPromise }
})
const raiseBrokenPromises = (journal: Journal) => Effect.gen(function* () {
  const { state, firstPromise, secondPromise } = yield* brokenPromiseParentReviewReady(journal)
  const parentLine = returnLine(brokenPromiseParentKey)
  const raised = yield* submit(journal, {
    ...parentLine, read: state.read, move: 'review',
    input: {
      findings: {
        outcomes: taskReviewCriteria(state, state.tasks.get(brokenPromiseParentKey)!).map((criterion) =>
          criterion._tag === 'Contract'
            ? { _tag: 'Breaks' as const, criterion, evidence: brokenPromiseCite }
            : { _tag: 'Holds' as const, criterion, evidence: brokenPromiseCite }),
        notes: [],
      },
    },
  }).pipe(auth(reviewAs(state, parentLine)))
  return { raised, firstPromise, secondPromise }
})
const replacementContractReadyToAccept = (journal: Journal) => Effect.gen(function* () {
  const { raised, firstPromise, secondPromise } = yield* raiseBrokenPromises(journal)
  const assessed = yield* staffInput(journal, {
    ...returnLine(brokenPromiseParentKey), read: raised.state.read, move: 'assess',
    input: { missed: 'Guidance', why: 'Both promises were not kept.' },
  })
  const fixLine = { line: 'Proposal', key: ProposalKey.make('proposal:contract-fix') } as const
  const submitted = yield* cliProposal(journal, assessed.state, {
    ...fixLine, move: 'submit',
    input: {
      subject: { _tag: 'Contract', parent: brokenPromiseParentKey },
      value: { _tag: 'Contract', promises: contractPromises('replacement'), basis: { _tag: 'None' } },
    },
  }, { _tag: 'Staff', session })
  const record = submitted.state.proposals.get(fixLine.key)
  if (!record) throw new Error('Missing replacement contract')
  const review = yield* assignProposalReview(journal, record, session, submitted.state.read)
  const phase = review.state.proposals.get(fixLine.key)?.phase
  if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing review')
  return { state: review.state, fixLine, queuedIn: phase.assignment.queuedIn, firstPromise, secondPromise }
})
const acceptReplacementContract = (journal: Journal) => Effect.gen(function* () {
  const { state, fixLine, queuedIn, firstPromise, secondPromise } = yield* replacementContractReadyToAccept(journal)
  const accepted = yield* cliProposal(journal, state, {
    ...fixLine, move: 'review', input: { findings: evidence('Holds', 'Contract'), risk: minorRisk },
  }, { _tag: 'Review', session, ...fixLine, queuedIn })
  return { accepted, firstPromise, secondPromise }
})

test('a parent review breaking two contract promises raises ContractWrong retaining both promises', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { raised, firstPromise, secondPromise } = yield* raiseBrokenPromises(journal)
    expect(raised.state.tasks.get(brokenPromiseParentKey)?.phase).toMatchObject({
      _tag: 'Raised', cause: { _tag: 'Work', reason: 'ContractWrong' },
      retained: { feedback: { _tag: 'BrokenPromise', promises: [{ text: firstPromise }, { text: secondPromise }] } },
    })
  })))))

test('accepting a replacement contract appends one Done.back event carrying every broken promise to the cited part', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, firstPromise, secondPromise } = yield* acceptReplacementContract(journal)
    expect(accepted.following).toContainEqual(expect.objectContaining({
      key: brokenPromiseSecond, from: 'Done', move: 'back',
      input: {
        _tag: 'BrokenPromise',
        promises: [
          { text: firstPromise, evidence: brokenPromiseCite },
          { text: secondPromise, evidence: brokenPromiseCite },
        ],
      },
    }))
  })))))

test('accepting a replacement contract returns the cited part to Sent with every broken promise in feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, firstPromise, secondPromise } = yield* acceptReplacementContract(journal)
    expect(accepted.state.tasks.get(brokenPromiseSecond)?.phase).toMatchObject({
      _tag: 'Sent',
      feedback: {
        _tag: 'BrokenPromise',
        promises: [
          { text: firstPromise, evidence: brokenPromiseCite },
          { text: secondPromise, evidence: brokenPromiseCite },
        ],
      },
      previous: { _tag: 'Present' },
    })
  })))))

test('accepting a replacement contract returns the ContractWrong parent to Split with every broken promise in feedback', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, firstPromise, secondPromise } = yield* acceptReplacementContract(journal)
    expect(accepted.state.tasks.get(brokenPromiseParentKey)?.phase).toMatchObject({
      _tag: 'Split',
      feedback: { _tag: 'BrokenPromise', promises: [{ text: firstPromise }, { text: secondPromise }] },
    })
  })))))

test('picking up a part returned for broken promises preserves every broken promise in Working across journal reload', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { accepted, firstPromise, secondPromise } = yield* acceptReplacementContract(journal)
    const picked = yield* serialBegin(journal, accepted.state, brokenPromiseSecond)
    expect(picked.state.tasks.get(brokenPromiseSecond)?.phase).toMatchObject({
      _tag: 'Working',
      attempt: { feedback: { _tag: 'BrokenPromise', promises: [{ text: firstPromise }, { text: secondPromise }] } },
      previous: { _tag: 'Present' },
    })
    const replayed = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
    expect(replayed).toEqual(picked.state)
  })))))

const returnSupersededQuote = (journal: Journal) => Effect.gen(function* () {
  const initial = yield* openSerialReturnParent(journal)
  const a = yield* finishSerialPart(journal, initial, serialFirst, serialFile('OLD-TEXT\nFACT', 1), serialQuote(1, 'OLD-TEXT'))
  const b = yield* finishSerialPart(journal, a.state, serialSecond, serialFile('NEW-TEXT\nFACT', 1), serialQuote(1, 'NEW-TEXT'))
  const reviewer = yield* serialAssigned(journal, b.state, taskKey)
  const parentPhase = reviewer.tasks.get(taskKey)?.phase
  if ((parentPhase?._tag !== 'ReadyToReview' && parentPhase?._tag !== 'Reviewing') || parentPhase.result._tag !== 'CollectedResults')
    throw new Error('Expected collected results on the parent review')
  const superseded = { ...serialQuote(1, 'OLD-TEXT'), source: { _tag: 'Part' as const, task: serialFirst, doneIn: a.event.number } }
  const returned = yield* serialReviewed(journal, reviewer, taskKey, serialFacts(reviewer, taskKey, superseded, 'Breaks'))
  const current = {
    source: { _tag: 'Part' as const, task: serialSecond, doneIn: b.event.number },
    observed: { _tag: 'Quote' as const, file: sharedFile, lines: { first: 1, last: 1 }, text: 'NEW-TEXT' },
  }
  return { returned, current }
})

test('a parent review breaking on a superseded quote emits Done.back to the current owner with rewritten quote evidence', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { returned, current } = yield* returnSupersededQuote(journal)
    expect(returned.following).toContainEqual(expect.objectContaining({
      key: serialSecond, from: 'Done', move: 'back',
      input: expect.objectContaining({
        _tag: 'Break', breaks: [expect.objectContaining({ evidence: current })],
      }),
    }))
  })))))

test('a superseded quote return places the current owner in Sent with rewritten review feedback across journal reload', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { returned, current } = yield* returnSupersededQuote(journal)
    expect(returned.state.tasks.get(serialSecond)?.phase).toMatchObject({
      _tag: 'Sent',
      feedback: { _tag: 'Review', breaks: [{ evidence: current }] },
      previous: { _tag: 'Present' },
    })
    const replayed = Result.getOrThrow(fold(yield* journal.eventsAfter(ReadPosition.make(0)), null, journalGuidance(journal).snapshot()))
    expect(replayed).toEqual(returned.state)
  })))))

test('a superseded quote return leaves the earlier superseded part in Done', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { returned } = yield* returnSupersededQuote(journal)
    expect(returned.state.tasks.get(serialFirst)?.phase._tag).toBe('Done')
  })))))
