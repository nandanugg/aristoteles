import { expect, test } from 'bun:test'
import { join } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { open, ownerInput, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, evidence, majorRisk, settingsValue } from '../../../../src/store/proposal.probe.ts'
import { artifactQuote, begin, commandOutcomes, promptDirection, reportReview, resultInput, taskKey, taskLine, toWorking } from '../../../../src/store/task.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { observeSession, startChild } from '../../../actions/staff-session.ts'
import { Brief, Direction, ModelName, ProposalKey, Rationale, ReadPosition, StaffingPlan, staffingVersion, type Project } from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { nextStep } from '../next-step.ts'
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
const reviewFix = (journal: Journal, project: Project) => Effect.gen(function* () {
  const draft = project.proposals.get(proposalLine.key)
  const live = project.sessions.get(session.key)
  if (!draft || live?._tag !== 'Live') throw new Error('Missing fix review duty')
  const { state } = yield* assignProposalReview(journal, draft, live, project.read)
  return (yield* cliProposal(journal, state, { ...proposalLine, move: 'review', input: {
    findings: evidence('Holds', draft.subject.value._tag),
    risk: majorRisk('The change is Major.'),
  } },
    { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })).state
})

for (const kind of ['success', 'fault', 'mutant'] as const) test('fix owner choice witness — ' + kind, () =>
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
