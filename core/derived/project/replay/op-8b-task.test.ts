// Brief 8b: the task pins the current responsibility, and a dropped task whose attempt was
// never observed owes its sender the finding that settles it. Both go through the shipped
// proposal, task and page paths.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { waitOnProject } from '../../../../adapters/cli/commands/project.ts'
import { projectTaskWords, waitReasonWords } from '../../../../adapters/words/project.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { dropRequiresFinding } from '../../../../adapters/web/app/task.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import {
  create, open, ownerInput, pipeline, session, staffInput, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { activateTasks, artifactQuote, draftFor, send, taskKey } from '../../../../src/store/task.probe.ts'
import { startWork } from '../../../../src/store/project-activation.probe.ts'
import { cliProposal, evidence } from '../../../../src/store/proposal.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { observeSession } from '../../../actions/staff-session.ts'
import {
  Brief, Name, Summary, Words, PartOrder, PartDraft, ProposalKey, ProposalValue, Rationale, responsibilityOf,
  AttemptNumber, StaffSessionKey, staffedIn, TaskKey, taskAdmission, unsettledAttempt, observationWaits,
  hostRole, staffOf, taskReviewer, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { taskDuty, waitReason } from '../../../derived/project/waits.ts'
import { readTrace, record, registeredChecks } from './driver.ts'

const finding = (tag: 'Finished' | 'NotStarted' | 'Partly') => ({ _tag: tag, evidence: [artifactQuote] }) as const

// A Responsibility edit goes through the ordinary proposal line: draft, submit, host review,
// owner acceptance. The accepted version is the derived current responsibility.
const acceptResponsibility = (
  journal: Journal, project: Project, value: Of<typeof ProposalValue>, key: Of<typeof ProposalKey>,
) => Effect.gen(function* () {
  const reviewer = staffOf(project, hostRole(project).key)!
  const live = [...project.sessions.values()].find((item) => item._tag === 'Live' && item.staff === reviewer.key)
  if (live?._tag !== 'Live') throw new Error('Missing host session for the responsibility review')
  const line = { line: 'Proposal', key } as const
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open', input: {
    subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
  } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing responsibility proposal')
  const assigned = yield* assignProposalReview(journal, proposal, live, submitted.state.read)
  const reviewing = assigned.state.proposals.get(key)
  if (reviewing?.phase._tag !== 'Reviewing' || reviewing.phase.assignment._tag !== 'Assigned')
    throw new Error('Missing assigned responsibility review')
  const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Responsibility') } },
    { _tag: 'Review', session: live, ...line, queuedIn: reviewing.phase.assignment.queuedIn })
  return (yield* cliProposal(journal, reviewed.state, { ...line, move: 'accept', input: {} })).state
})

test('a sent task pins the accepted responsibility, and the brief shows it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const started = (yield* startWork(journal, active)).state
    const host = hostRole(started)
    const previous = responsibilityOf(started, host.key)!
    const value = Schema.decodeUnknownSync(ProposalValue)({ _tag: 'Responsibility', role: host.key, icon: host.icon,
      summary: { lead: 'Write clearer results', points: ['Write clearer results'] }, introduction: 'Read the result first',
      duties: ['Write the result', 'Name the evidence'] })
    const accepted = yield* acceptResponsibility(journal, started, value, ProposalKey.make('proposal:responsibility-host'))
    const current = responsibilityOf(accepted, host.key)!
    expect(Number(current.number)).toBe(2)
    expect(Number(current.acceptedIn)).toBeGreaterThan(Number(previous.acceptedIn))
    // A read from before the acceptance cannot pin the old version.
    expect(yield* Effect.result(send(journal, started.read))).toMatchObject({
      _tag: 'Failure', failure: { code: 'Stale' },
    })
    // The host sends the task through the same action the CLI and page use.
    const committed = yield* send(journal, accepted.read)
    const project = committed.state
    const task = project.tasks.get(taskKey)!
    expect(task.responsibility).toEqual(current)
    expect(taskReviewer(task)).toBe(pipeline.key)
    expect(task.reviewerResponsibility).toEqual(responsibilityOf(project, taskReviewer(task))!)
    const brief = projectTaskWords(project, task)
    expect(brief).toContain(`responsibility version ${current.number}`)
    expect(brief).toContain('Name the evidence')
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    expect(page.current()?.tasks.get(taskKey)?.responsibility).toEqual(current)
  })))),
  30_000,
)

const part = (
  key: string, stage: Of<typeof PartDraft>['stage'],
  order: Of<typeof PartOrder> = { _tag: 'Independent' },
): Of<typeof PartDraft> => ({
  task: TaskKey.make('task:' + key), name: Name.make('Part ' + key),
  summary: Summary.make({ lead: Words.make('Complete the part.'), points: [Words.make('It fits one attempt.')] }),
  brief: Brief.make('Complete the part.'),
  stage, reviewer: pipeline.key, order, why: Rationale.make('This part fits one attempt.'), labels: [], artifact: { _tag: 'None' as const },
})

const plan = (parts: readonly Of<typeof PartDraft>[]) => ({
  why: 'Separate the work by purpose.', reviewFit: 'The handoff can be reviewed in one pass.', parts,
})

test('a dropped unsettled task owes its sender the finding, and the successor starts after it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    let project = (yield* startWork(journal, active)).state
    const parent = TaskKey.make('task:parent')
    const first = TaskKey.make('task:first')
    const second = TaskKey.make('task:second')
    const { key, ...draft } = draftFor(project, parent)
    project = (yield* ownerInput(journal, {
      line: 'Task', key, read: project.read, move: 'open',
      input: { _tag: 'Partition', ...draft, partition: plan([
        part('first', draft.stage), part('second', draft.stage, { _tag: 'Serial', after: [first], needs: 'Finished' }),
      ]) },
    })).state
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'next', input: {} }, session)).state
    project = (yield* staffInput(journal, { line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.' } }, session)).state
    const ended = yield* observeSession(journal, project, session.key, 'Ended')
    project = ended.state
    const dropped = project.tasks.get(first)!
    const droppedRead = project.read
    const pageSnapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => pageSnapshot.json()), () => {}))
    expect(dropped.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'None' } })
    expect(unsettledAttempt(dropped)).toBe(AttemptNumber.make(1))
    expect(taskDuty(dropped)).toBe('Sender')
    expect(waitReason(project, dropped)).toEqual({ _tag: 'Unsettled', task: first, attempt: AttemptNumber.make(1) })
    expect(waitReasonWords(project, dropped)!.title).toContain('Its sender reports what it found and settles the drop.')
    expect(projectTaskWords(project, dropped)).toContain('settle the drop')
    expect(dropRequiresFinding(project, dropped)).toBe(true)

    const successor = project.tasks.get(second)!
    expect(taskAdmission(project, successor)).toBe('Ready')
    expect(observationWaits(project, successor)).toEqual([first])

    const replacementKey = StaffSessionKey.make('session:settle-' + project.read)
    project = (yield* startSession(journal, project, {
      key: replacementKey, staff: session.staff, address: session.address, staffedIn: staffedIn(project),
    })).state
    const sender = project.sessions.get(replacementKey)
    if (sender?._tag !== 'Live') throw new Error('Missing replacement sender session')
    // `work wait` offers the sender the settle move, not the blocked successor.
    const offered = yield* waitOnProject(journal, Effect.succeed(sender.key), project.read)
    expect(offered.step).toMatchObject({ _tag: 'Available', for: 'Stop',
      subject: { _tag: 'Task', task: { key: first } } })
    // The successor may not start on the unsettled drop.
    expect(yield* Effect.result(staffInput(journal, {
      line: 'Task', key: second, read: project.read, move: 'next', input: {},
    }, sender))).toMatchObject({
      _tag: 'Failure', failure: { why: expect.stringContaining('Observe what') },
    })
    const settled = (yield* staffInput(journal, {
      line: 'Task', key: first, read: project.read, move: 'drop',
      input: { why: 'The part is no longer needed.', found: finding('Finished') },
    }, sender)).state
    expect(settled.tasks.get(first)?.phase).toMatchObject({ _tag: 'Dropped', found: { _tag: 'Finished' } })
    expect(unsettledAttempt(settled.tasks.get(first)!)).toBeUndefined()
    expect(taskDuty(settled.tasks.get(first)!)).toBe('None')
    expect(waitReason(settled, settled.tasks.get(first)!)).toEqual({ _tag: 'Ready' })
    expect(dropRequiresFinding(settled, settled.tasks.get(first)!)).toBe(false)
    expect(observationWaits(settled, settled.tasks.get(second)!)).toEqual([])
    const picked = (yield* staffInput(journal, {
      line: 'Task', key: second, read: settled.read, move: 'next', input: {},
    }, sender)).state
    expect(picked.tasks.get(second)?.phase).toMatchObject({ _tag: 'Working', attempt: { number: 1 } })

    // The page opened at the session-end drop folds the settle and successor events.
    const stream = yield* projectEvents(journal, droppedRead)
    expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => stream.json())))).toEqual(picked)
  })))),
  30_000,
)

// D1's model case: a Sent task with a retained result drops settled; the mutant forgets the
// retained observation and leaves the drop unsettled, so the trace shows the false duty.
test('the settled Sent witnesses carry the retained observation', () => {
  const check = 'settledSent'
  const root = resolve(import.meta.dir, '../../../..')
  expect(registeredChecks(root)).toContain(check)
  const kinds = ['success', 'fault', 'mutant'] as const
  const traces = kinds.map((kind) =>
    readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind))
  expect(new Set(traces.map(({ modelRevision }) => modelRevision)).size).toBe(1)
  const final = (index: number) => record(traces[index]!.states.at(-1)!.state)
  expect(final(0)).toMatchObject({ retained: true, phase: 'Dropped', settled: true, successor: true })
  expect(final(1)).toMatchObject({ retained: false, phase: 'Dropped', settled: true, successor: true })
  expect(traces[2]!.states.some(({ state }) => {
    const row = record(state)
    return row.retained === true && row.phase === 'Dropped' && row.settled === false
  })).toBe(true)
})
