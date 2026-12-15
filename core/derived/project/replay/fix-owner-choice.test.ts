import { expect, test } from 'bun:test'
import { journalGuidance } from '../../../services/project.ts'
import { Database } from 'bun:sqlite'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot, projectSubmission } from '../../../../adapters/web/project.ts'
import { open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { ownerAuthority } from '../../../../src/store/question.probe.ts'
import { cliProposal, evidence, majorRisk, minorRisk, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { artifactQuote, begin, commandOutcomes, promptDirection, reportReview, resultInput, taskKey, taskLine, toWorking } from '../../../../src/store/task.probe.ts'
import { Authority } from '../../../actions/project.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { observeSession, readOpenProject, startChild } from '../../../actions/staff-session.ts'
import { Direction, Brief, ModelName, ProposalEvent, ProposalKey, Rationale, ReadPosition, StaffingPlan, staffingVersion, takeAsIsEligibility, copyProjectGuidance, type Of, type Project, type RaiseReason } from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { noHistory } from '../../../state/history.ts'
import { applyProposalMove } from '../../../state/proposal.ts'
import { nextStep } from '../next-step.ts'
import { ownerWaits } from '../owner-waits.ts'
import { integer, readTrace, record } from './driver.ts'
import { picked } from './itf.probe.ts'

const check = 'fixOwnerChoice'
const origin = ReadPosition.make(0)
const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const why = Rationale.make('The review evidence identifies the cause.')
const fixDirection = (revision: number) => Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: standard.rules.map((rule) => ({ ...rule, brief: Brief.make('Use a clear result. Revision ' + revision) })),
  })),
})
const fixStaffing = (project: Project) => {
  const version = staffingVersion(project)
  if (version?.value._tag !== 'Staffing') throw new Error('Expected accepted staffing')
  const plan = version.value
  const staff = new Map([...plan.staff].map(([key, row]) => [key, { ...row, model: ModelName.make('stronger-model') }]))
  return { _tag: 'Staffing', ...Schema.encodeSync(StaffingPlan)({ staff, subscriptions: plan.subscriptions }) } as const
}

const raiseAfterReview = (journal: Journal, project: Project) => Effect.gen(function* () {
  const task = project.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  return (yield* reportReview(journal, assigned, 'Breaks')).state
})
const assess = (journal: Journal, read: Project['read'], missed: 'Staff' | 'Guidance' | 'MovingArtifact') =>
  staffInput(journal, { ...taskLine, move: 'assess', read, input: { missed, why } })
// A started Raised task states what its attempt left when it is dropped; takeAsIs does not.
const taskMove = (journal: Journal, project: Project, move: 'takeAsIs' | 'drop', owner: boolean) => {
  const input = move === 'drop'
    ? { ...taskLine, move, read: project.read,
        input: { why, found: { _tag: 'Partly' as const, evidence: [artifactQuote] } } }
    : { ...taskLine, move, read: project.read, input: { why } }
  return owner ? ownerInput(journal, input) : staffInput(journal, input)
}
const reviewFixCommitted = (journal: Journal, project: Project, risk: 'Minor' | 'Major' = 'Major') => Effect.gen(function* () {
  const draft = project.proposals.get(proposalLine.key)
  const live = project.sessions.get(session.key)
  if (!draft || live?._tag !== 'Live') throw new Error('Missing fix review duty')
  const { state } = yield* assignProposalReview(journal, draft, live, project.read)
  return yield* cliProposal(journal, state, { ...proposalLine, move: 'review', input: {
    facts: evidence('Holds', draft.subject.value._tag),
    risk: risk === 'Minor' ? minorRisk : majorRisk('The change is Major.'),
  } },
    { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })
})
const reviewFix = (journal: Journal, project: Project) =>
  Effect.map(reviewFixCommitted(journal, project), ({ state }) => state)

for (const kind of ['success', 'fault', 'mutant'] as const) test('Raised fix owner choice and retry bound — ' + kind, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const trace = readTrace(join(import.meta.dir, 'traces', check + '-' + kind + '.itf.json.gz'), check, kind)
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    expect(trace.states[0]!.state.retained).toBe(true)
    let state = yield* raiseAfterReview(journal, working)
    const response = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => response.json()), () => {}))
    const beforeProposal = state.read
    let firstReview = beforeProposal
    let blocked = false
    let refusal: string | undefined
    for (const step of trace.states.slice(1)) {
      const before = state
      const actor = picked(step.picks.actor)
      switch (step.action) {
        case '': break
        case 'assess': {
          const missed = picked(step.picks.missed)
          const live = state.sessions.get(session.key)
          if (live?._tag !== 'Live') throw new Error('Expected pipeline authority')
          expect(nextStep(state, live, yield* journal.eventsAfter(origin), state.read)).toMatchObject({ for: 'Assess' })
          state = (yield* assess(journal, state.read, missed === 'StaffMiss' ? 'Staff' : missed === 'MovingArtifact' ? 'MovingArtifact' : 'Guidance')).state
          break
        }
        case 'submitFirst': {
          const task = state.tasks.get(taskKey)
          const value = task?.phase._tag === 'Raised' && task.phase.fix._tag === 'Assessed' &&
            task.phase.fix.assessment.missed !== 'Guidance' ? fixStaffing(state) : fixDirection(1)
          const committed = yield* cliProposal(journal, state, {
            ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value },
          }, byPipeline)
          expect(committed.following).toEqual([])
          expect(committed.state.tasks.get(taskKey)).toEqual(task)
          state = committed.state
          break
        }
        case 'review': {
          state = yield* reviewFix(journal, state)
          if (firstReview === beforeProposal) firstReview = state.read
          break
        }
        case 'sendBack':
          state = (yield* cliProposal(journal, state, { ...proposalLine, move: 'sendBack', input: { why } })).state
          break
        case 'resubmit': {
          const draft = state.proposals.get(proposalLine.key)
          const value = draft?.subject._tag === 'Fix' && draft.subject.value._tag === 'Staffing'
            ? fixStaffing(state) : fixDirection(2)
          const input = { ...proposalLine, move: 'submit', input: { value } }
          expect(Result.getOrThrow(Result.flip(yield* Effect.result(cliProposal(journal, state, input, byPipeline)))).code).toBe('Stale')
          const current = state.tasks.get(taskKey)
          const missed = current?.phase._tag === 'Raised' && current.phase.fix._tag === 'Assessed'
            ? current.phase.fix.assessment.missed : 'Guidance'
          state = (yield* assess(journal, state.read, missed)).state
          state = (yield* cliProposal(journal, state, input, byPipeline)).state
          break
        }
        case 'accept': {
          const request = { ...proposalLine, move: 'accept', input: {} }
          const accepted = typeof step.state.proposal === 'object' && record(step.state.proposal!).tag === 'Accepted'
          const proposal = state.proposals.get(proposalLine.key)
          // The engine rule "end the staff's previous-model session before accepting a staffing fix"
          // is a precondition the replay sets up explicitly: fixOwnerChoice models proposals and
          // retries, not sessions, so the model omits sessions.
          if (accepted && proposal?.subject._tag === 'Fix' && proposal.subject.value._tag === 'Staffing')
            state = (yield* observeSession(journal, state, session.key, 'Ended')).state
          const read = integer(picked(step.picks.read)) === 1 ? firstReview : state.read
          const beforeAccept = state.read
          if (accepted && (proposal?.changedIn ?? 0) > firstReview) {
            const stale = yield* Effect.result(ownerInput(journal, { ...request, read: firstReview }))
            expect(Result.getOrThrow(Result.flip(stale)).code).toBe('Stale')
            expect(yield* journal.eventsAfter(beforeAccept)).toEqual([])
          }
          const result = yield* Effect.result(actor === 9 ? ownerInput(journal, { ...request, read }) : staffInput(journal, { ...request, read }))
          if (!accepted) {
            expect(result._tag).toBe('Failure')
            expect(yield* journal.eventsAfter(beforeAccept)).toEqual([])
          } else if (Result.isFailure(result)) {
            refusal = result.failure.code
            blocked = true
            expect(yield* journal.eventsAfter(beforeAccept)).toEqual([])
          } else {
            const committed = result.success
            expect(committed.following.map(({ move }) => move)).toEqual(
              proposal?.subject._tag === 'Fix' && proposal.subject.value._tag === 'Staffing' ? ['apply', 'applyFix'] : ['applyFix'])
            state = committed.state
          }
          break
        }
        case 'takeAsIs':
        case 'drop': {
          const result = yield* Effect.result(taskMove(journal, state, step.action, actor === 9))
          expect(Result.getOrThrow(Result.flip(result)).code).toBe('WrongActor')
          break
        }
        case 'tryAgain': {
          const result = yield* Effect.result(staffInput(journal, { ...taskLine, move: 'tryAgain', input: {}, read: state.read }))
          const retries = integer(step.state.retries)
          const current = state.tasks.get(taskKey)
          if (current?.phase._tag === 'Raised' && current.automaticRetry._tag === 'Used') {
            expect(Result.getOrThrow(Result.flip(result)).code).toBe('WrongMove')
            expect(yield* journal.eventsAfter(before.read)).toEqual([])
            blocked = retries > 1
          } else state = Result.getOrThrow(result).state
          break
        }
        case 'raiseAgain': {
          const { state: working } = yield* begin(journal, state.read)
          expect(working.tasks.get(taskKey)?.phase).toMatchObject({
            _tag: 'Working', attempt: { number: 2, feedback: { _tag: 'Review' } },
          })
          state = yield* raiseAfterReview(journal, working)
          break
        }
        default: throw new Error('Unexpected fix witness action: ' + step.action)
      }
      const events = yield* projectEvents(journal, ReadPosition.make(page.current()?.read ?? 0))
      expect(Result.getOrThrow(receiveProjectPayload(page, yield* Effect.promise(() => events.json())))).toEqual(state)
      expect(Result.getOrThrow(fold(yield* journal.eventsAfter(origin), null, journalGuidance(journal).snapshot()))).toEqual(state)
      if (blocked) break
      const task = state.tasks.get(taskKey)
      expect(task?.phase._tag).toBe(step.state.phase === 'SentAgain' ? 'Sent' : 'Raised')
      if (task?.phase._tag === 'Raised')
        expect(task.automaticRetry).toEqual(integer(step.state.retries) === 0 ? { _tag: 'Available' } : { _tag: 'Used' })
      const expected = step.state.proposal === 'Removed' ? undefined : String(record(step.state.proposal!).tag).replace('ProposalReview', 'Reviewing')
      expect<unknown>(state.proposals.get(proposalLine.key)?.phase._tag).toBe(expected)
    }
    expect(blocked).toBe(kind === 'mutant')
    if (kind === 'mutant') expect(refusal).toBeDefined()
    if (kind === 'success') {
      expect(state.tasks.get(taskKey)?.direction).toMatchObject({ number: 2, value: fixDirection(2) })
      const duplicate = yield* Effect.result(ownerInput(journal, { ...proposalLine, move: 'accept', input: {}, read: state.read }))
      expect(duplicate._tag).toBe('Failure')
    }
    if (kind === 'fault') {
      // The engine rule "end the staff's previous-model session before accepting a staffing fix"
      // is a precondition the replay sets up explicitly: fixOwnerChoice models proposals and
      // retries, not sessions, so the model omits sessions.
      state = (yield* observeSession(journal, state, session.key, 'Ended')).state
      const accepted = yield* ownerInput(journal, { ...proposalLine, move: 'accept', input: {}, read: state.read })
      expect(accepted.following.map(({ move }) => move)).toEqual(['apply', 'applyFix'])
      expect(accepted.state.tasks.get(taskKey)).toMatchObject({
        retryCount: 0, phase: { _tag: 'Sent', feedback: { _tag: 'Review' } },
      })
    }
  })))))

for (const risk of ['Minor', 'Major'] as const)
  test('a ' + risk + ' guidance fix follows its review judgement', () =>
    withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
      const raised = yield* raiseAfterReview(journal, working)
      const { state: assessed } = yield* assess(journal, raised.read, 'Guidance')
      const { state: submitted } = yield* cliProposal(journal, assessed, {
        ...proposalLine, move: 'submit', input: {
          subject: { _tag: 'Fix', task: taskKey },
          value: fixDirection(1),
        },
      }, byPipeline)
      const reviewed = yield* reviewFixCommitted(journal, submitted, risk)
      const proposal = reviewed.state.proposals.get(proposalLine.key)
      const ownerWait = ownerWaits(reviewed.state, reviewed.state.owner)
        .some(({ subject }) => subject._tag === 'Proposal' && subject.proposal.key === proposalLine.key)
      if (risk === 'Minor') {
        expect(proposal?.phase._tag).toBe('Accepted')
        expect(reviewed.following.map(({ move }) => move)).toEqual(['applyFix'])
        expect(ownerWait).toBe(false)
        expect(reviewed.state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
      } else {
        expect(proposal?.phase._tag).toBe('WaitingForOwner')
        expect(reviewed.following).toEqual([])
        expect(ownerWait).toBe(true)
        expect(reviewed.state.tasks.get(taskKey)?.phase._tag).toBe('Raised')
      }
    })))))

test('task closure and pending fix withdrawal share one append', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const { state: assessed } = yield* assess(journal, raised.read, 'Guidance')
    const proposed = (value: unknown) => cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value },
    }, byPipeline)
    const wrongKind = yield* Effect.result(proposed(fixStaffing(assessed)))
    expect(Result.getOrThrow(Result.flip(wrongKind)).code).toBe('WrongMove')
    const wrongTier = yield* Effect.result(proposed({ ...fixDirection(1), brief: 'Changed the whole direction.' }))
    expect(Result.getOrThrow(Result.flip(wrongTier)).code).toBe('InvalidInput')
    expect(yield* journal.eventsAfter(assessed.read)).toEqual([])
    const { state: submitted } = yield* cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
    }, byPipeline)
    const reviewed = yield* reviewFix(journal, submitted)
    const write = (sql: string) => Effect.sync(() => {
      const db = new Database(join(path, 'journal.db'))
      try { db.exec(sql) } finally { db.close() }
    })
    yield* write(`CREATE TRIGGER fail_withdrawal BEFORE INSERT ON project_event WHEN NEW.number = ${reviewed.read + 2}
      BEGIN SELECT RAISE(ABORT, 'test interrupted append'); END`)
    expect(Result.getOrThrow(Result.flip(yield* Effect.result(taskMove(journal, reviewed, 'drop', true)))).code).toBe('Unavailable')
    expect(yield* journal.eventsAfter(reviewed.read)).toEqual([])
    yield* write('DROP TRIGGER fail_withdrawal')
    const dropped = yield* taskMove(journal, reviewed, 'drop', true)
    expect(dropped.following.map(({ move }) => move)).toEqual(['remove'])
    expect(dropped.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Dropped', why, observed: { _tag: 'Present' } })
    expect(dropped.state.proposals.get(proposalLine.key)?.phase).toEqual({ _tag: 'Removed' })
  })))))

for (const retained of [false, true]) test('page take as is requires an actual finished result — ' + retained, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const state = retained ? yield* raiseAfterReview(journal, working)
      : (yield* staffInput(journal, { ...taskLine, move: 'raise', read: working.read,
        input: { attempt: 1, reason: 'WrongTask', evidence: [artifactQuote] },
      })).state
    const request = new Request('http://localhost/api/project/submissions', { method: 'POST',
      body: JSON.stringify({ ...taskLine, move: 'takeAsIs', read: state.read, input: { why } }) })
    const response = yield* projectSubmission(journal, request).pipe(
      Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }),
    )
    expect(response.status).toBe(retained ? 200 : 409)
    const events = yield* journal.eventsAfter(state.read)
    expect(events).toHaveLength(retained ? 1 : 0)
    const current = Result.getOrThrow(fold(events, state, journalGuidance(journal).snapshot()))
    expect(current?.tasks.get(taskKey)?.phase).toMatchObject(retained
      ? { _tag: 'Done', accepted: { _tag: 'Owner', why }, result: { answer: 'Result' } }
      : { _tag: 'Raised', retained: { _tag: 'NoResult' } })
  })))))


test('a Major fix returned by the owner cannot be judged Minor on resubmit', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const { state: assessed } = yield* assess(journal, raised.read, 'Guidance')
    const submitted = yield* cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: {
        subject: { _tag: 'Fix' as const, task: taskKey }, value: fixDirection(1),
      },
    }, byPipeline)
    const reviewed = yield* reviewFix(journal, submitted.state)
    expect(reviewed.proposals.get(proposalLine.key)?.phase._tag).toBe('WaitingForOwner')
    const returned = yield* cliProposal(journal, reviewed, { ...proposalLine, move: 'sendBack', input: { why } })
    const reassessed = yield* assess(journal, returned.state.read, 'Guidance')
    const again = yield* cliProposal(journal, reassessed.state, {
      ...proposalLine, move: 'submit', input: { value: fixDirection(2) },
    }, byPipeline)
    expect(again.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
    const draft = again.state.proposals.get(proposalLine.key)
    const live = again.state.sessions.get(session.key)
    if (!draft || draft.phase._tag !== 'Reviewing' || draft.phase.assignment._tag !== 'Waiting' ||
        live?._tag !== 'Live') throw new Error('Expected the waiting fix review')
    const assigned = yield* assignProposalReview(journal, draft, live, again.state.read)
    const reviewedPhase = assigned.state.proposals.get(proposalLine.key)?.phase
    if (reviewedPhase?._tag !== 'Reviewing' || reviewedPhase.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const authority = { _tag: 'Review' as const, session: live, ...proposalLine, queuedIn: draft.changedIn }
    const beforeMinor = assigned.state.read
    const minor = yield* Effect.result(cliProposal(journal, assigned.state, {
      ...proposalLine, move: 'review', input: { facts: evidence('Holds', 'Direction'), risk: minorRisk },
    }, authority))
    expect(Result.getOrThrow(Result.flip(minor))).toMatchObject({
      code: 'InvalidInput', why: expect.stringContaining('Judge this change Major'),
    })
    expect(yield* journal.eventsAfter(beforeMinor)).toEqual([])
    const afterMinor = yield* readOpenProject(journal)
    expect(afterMinor.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
    expect(afterMinor.read).toBe(beforeMinor)
    const majored = yield* cliProposal(journal, assigned.state, {
      ...proposalLine, move: 'review', input: { facts: evidence('Holds', 'Direction'), risk: majorRisk('The change is Major.') },
    }, authority)
    expect(majored.state.proposals.get(proposalLine.key)?.phase._tag).toBe('WaitingForOwner')
    expect(majored.state.proposals.get(proposalLine.key)?.phase).toMatchObject({
      review: { _tag: 'Reviewed', risk: { _tag: 'Major' } },
    })
    const accepted = yield* cliProposal(journal, majored.state, { ...proposalLine, move: 'accept', input: {} })
    expect(accepted.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Accepted')
    expect(accepted.state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
  })))))

test('a fix returned by review may be resubmitted and reviewed anew', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const { state: assessed } = yield* assess(journal, raised.read, 'Guidance')
    const submitted = (yield* cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: {
        subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1),
      },
    }, byPipeline)).state
    const draft = submitted.proposals.get(proposalLine.key)
    const live = submitted.sessions.get(session.key)
    if (!draft || draft.phase._tag !== 'Reviewing' || draft.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
      throw new Error('Expected the waiting fix review')
    const assigned = yield* assignProposalReview(journal, draft, live, submitted.read)
    const phase = assigned.state.proposals.get(proposalLine.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const returned = yield* cliProposal(journal, assigned.state, { ...proposalLine, move: 'review',
      input: { facts: evidence('Breaks', 'Direction'), risk: majorRisk('The fix does not hold.') },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn: phase.assignment.queuedIn })
    expect(returned.state.proposals.get(proposalLine.key)?.phase).toMatchObject({
      _tag: 'Drafting', feedback: { _tag: 'Review' },
    })
    const again = yield* cliProposal(journal, returned.state, {
      ...proposalLine, move: 'submit', input: { value: fixDirection(2) },
    }, byPipeline)
    expect(again.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a Minor fix whose task left Assessed is refused at review', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const { state: assessed } = yield* assess(journal, raised.read, 'Guidance')
    const submitted = (yield* cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: {
        subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1),
      },
    }, byPipeline)).state
    const draft = submitted.proposals.get(proposalLine.key)
    const live = submitted.sessions.get(session.key)
    if (!draft || draft.phase._tag !== 'Reviewing' || draft.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
      throw new Error('Expected the waiting fix review')
    const assigned = yield* assignProposalReview(journal, draft, live, submitted.read)
    const phase = assigned.state.proposals.get(proposalLine.key)?.phase
    if (phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned')
      throw new Error('Expected the assigned fix review')
    const task = assigned.state.tasks.get(taskKey)
    if (task?.phase._tag !== 'Raised') throw new Error('Expected the raised task')
    const obsoleteState = copyProjectGuidance(assigned.state, { ...assigned.state, tasks: new Map(assigned.state.tasks).set(taskKey,
      { ...task, phase: { ...task.phase, fix: { _tag: 'Unassessed' as const } } } as typeof task) })
    const event = Schema.decodeUnknownSync(ProposalEvent)({
      line: 'Proposal', key: proposalLine.key, from: 'Reviewing', move: 'next',
      input: { facts: evidence('Holds', 'Direction'), risk: minorRisk, queuedIn: phase.assignment.queuedIn },
      actor: { _tag: 'Session', key: live.key },
      number: obsoleteState.read + 1, read: obsoleteState.read, at: new Date().toISOString(),
    })
    const snapshot = journalGuidance(journal).snapshot()
    const reviewed = applyProposalMove(obsoleteState, event, { ...noHistory, guidance: snapshot, snapshot })
    expect(reviewed).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
    expect(obsoleteState.proposals.get(proposalLine.key)?.phase._tag).toBe('Reviewing')
  })))))

test('a moving-artifact reassessment leaves the policy with the app and keeps the owner choice', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    const phase = raised.tasks.get(taskKey)?.phase
    if (phase?._tag !== 'Raised' || phase.cause._tag !== 'Work') throw new Error('Expected raised work evidence')
    const reasons: readonly (readonly [Of<typeof RaiseReason>, 'Allowed' | 'WrongMove'])[] = [
      ['Tries', 'Allowed'], ['Misses', 'Allowed'], ['NoRule', 'Allowed'], ['ContractWrong', 'Allowed'],
      ['TooBig', 'WrongMove'], ['WrongTask', 'WrongMove'],
    ]
    for (const [reason, expected] of reasons) {
      const cause = { _tag: 'Work' as const, reason, evidence: phase.cause.evidence }
      expect(takeAsIsEligibility({ ...phase, cause })).toBe(expected)
      expect(takeAsIsEligibility({ ...phase, cause, retained: { _tag: 'NoResult' } })).toBe('WrongMove')
    }
    expect(takeAsIsEligibility({
      ...phase, cause: { _tag: 'Budget' as const, why: Rationale.make('The run spent its budget.') },
    })).toBe('Allowed')
    const { state: assessed } = yield* assess(journal, raised.read, 'Guidance')
    const { state: submitted } = yield* cliProposal(journal, assessed, {
      ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
    }, byPipeline)
    const reviewed = yield* reviewFix(journal, submitted)
    const { state: returned } = yield* cliProposal(journal, reviewed, { ...proposalLine, move: 'sendBack', input: { why } })
    const reassessed = yield* assess(journal, returned.read, 'MovingArtifact')
    expect(reassessed.following.map(({ move }) => move)).toEqual(['remove'])
    expect(reassessed.state.proposals.get(proposalLine.key)?.phase._tag).toBe('Removed')
    expect(reassessed.state.tasks.get(taskKey)?.phase).toMatchObject({
      _tag: 'Raised', fix: { _tag: 'Assessed', assessment: { missed: 'MovingArtifact', why } },
    })
    const accepted = yield* taskMove(journal, reassessed.state, 'takeAsIs', true)
    expect(accepted.state.tasks.get(taskKey)?.phase).toMatchObject({ _tag: 'Done', accepted: { _tag: 'Owner', why } })
  })))))
