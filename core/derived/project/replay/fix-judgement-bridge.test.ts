// Bridge for registered model check `fixJudgement`:
// A change's judged size routes its fresh review: Minor auto-accepts on review when it holds,
// while Major waits for the owner and never auto-accepts. Once the owner sends back a Major
// change, its next review must be Major: the real engine preserves `returnedAfterMajor` across
// resubmit and refuses a downgraded Minor judgement (`InvalidInput`), catching the unguarded mutant.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { open, session, staffInput, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, evidence, majorRisk, minorRisk, settingsValue } from '../../../../src/store/proposal.probe.ts'
import {
  commandOutcomes, promptDirection, reportReview, resultInput, taskKey, taskLine, toWorking,
} from '../../../../src/store/task.probe.ts'
import { assignProposalReview } from '../../../actions/proposal.ts'
import { readOpenProject, startChild } from '../../../actions/staff-session.ts'
import {
  Brief, Direction, ProposalKey, Rationale, ReadPosition, proposalChangeMajor,
  type Project, type Proposal,
} from '../../../schema/project.ts'
import { journalGuidance, type Journal } from '../../../services/project.ts'
import { fold } from '../../../state/project.ts'
import { ownerWaits } from '../owner-waits.ts'
import { expectConsistent } from './derivation.probe.ts'
import { readTrace, registeredChecks } from './driver.ts'
import { picked } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const fixtures = join(import.meta.dir, 'traces')
const check = 'fixJudgement'
const kinds = ['success', 'fault', 'mutant'] as const
const origin = ReadPosition.make(0)
const proposalKey = ProposalKey.make('proposal:fix')
const proposalLine = { line: 'Proposal', key: proposalKey } as const
const byPipeline = { _tag: 'Staff', session } as const
const why = Rationale.make('The review evidence identifies the cause.')

const ModelProposal = Schema.Union([
  Schema.Struct({ tag: Schema.Literal('Drafting'), value: Schema.Number }),
  Schema.Struct({
    tag: Schema.Literal('ProposalReview'),
    value: Schema.Struct({ draft: Schema.Number, review: Schema.Literal('Waiting') }),
  }),
  Schema.Struct({ tag: Schema.Literal('WaitingForOwner'), value: Schema.Number }),
  Schema.Struct({ tag: Schema.Literal('Accepted'), value: Schema.Number }),
])

const ModelState = Schema.Struct({
  proposal: ModelProposal,
  major: Schema.Boolean,
  sentBack: Schema.Boolean,
  ownerAccepted: Schema.Boolean,
})
const decodeState = Schema.decodeUnknownSync(ModelState)

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(fixtures, check + '-' + kind + '.itf.json.gz'), check, kind)

// Single-rule brief edit: never structurally Major under `proposalChangeMajor`, so only the
// reviewer's judgement and `returnedAfterMajor` (`noDowngrade`) govern Minor vs Major routing.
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

const assessGuidance = (journal: Journal, read: Project['read']) =>
  staffInput(journal, { ...taskLine, move: 'assess', read, input: { missed: 'Guidance', why } })

const hasOwnerWait = (project: Project) =>
  ownerWaits(project, project.owner).some(({ subject }) =>
    subject._tag === 'Proposal' && subject.proposal.key === proposalKey)

const observedProposal = (proposal: Proposal | undefined, draft: number) => {
  if (!proposal) return { tag: 'Drafting' as const, value: draft }
  switch (proposal.phase._tag) {
    case 'Drafting': return { tag: 'Drafting' as const, value: draft }
    case 'Reviewing': return {
      tag: 'ProposalReview' as const,
      value: { draft, review: proposal.phase.assignment._tag },
    }
    case 'WaitingForOwner': return { tag: 'WaitingForOwner' as const, value: draft }
    case 'Accepted': return { tag: 'Accepted' as const, value: draft }
    case 'Removed': throw new Error('Unexpected Removed phase in fixJudgement replay')
  }
}

test('fixJudgement is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => traceOf(kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const trace = traceOf(kind)
    const journal = yield* open(path)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* raiseAfterReview(journal, working)
    let state: Project = (yield* assessGuidance(journal, raised.read)).state
    let intendedRisk: 'Minor' | 'Major' = 'Minor'

    const observe = () => Effect.gen(function* () {
      const current = yield* readOpenProject(journal)
      const events = yield* journal.eventsAfter(origin)
      expect(Result.getOrThrow(fold(events, null, journalGuidance(journal).snapshot()))).toEqual(current)
      expectConsistent(current)
      const proposal = current.proposals.get(proposalKey)
      const proposalEvents = events.filter((event) => event.line === 'Proposal' && event.key === proposalKey)
      const ownerSendBacks = proposalEvents.filter((event) => event.from === 'WaitingForOwner' && event.move === 'sendBack').length
      const ownerAccepted = proposalEvents.some((event) =>
        event.from === 'WaitingForOwner' && event.move === 'accept' && event.actor._tag === 'Human')
      const lastReview = [...proposalEvents].reverse().find((event) =>
        event.line === 'Proposal' && event.from === 'Reviewing' && event.move === 'next')
      const sentBack = proposal?.returnedAfterMajor._tag === 'Present'
      const major = sentBack
        ? true
        : proposal?.phase._tag === 'WaitingForOwner' && proposal.phase.review._tag === 'Reviewed'
          ? proposal.phase.review.risk._tag === 'Major'
          : proposal?.phase._tag === 'Accepted'
            ? lastReview?.line === 'Proposal' && lastReview.from === 'Reviewing' && lastReview.move === 'next' &&
              lastReview.input.risk._tag === 'Major'
            : proposal?.phase._tag === 'Reviewing'
              ? intendedRisk === 'Major'
              : false
      return {
        proposal: observedProposal(proposal, 1 + ownerSendBacks),
        major,
        sentBack,
        ownerAccepted,
      }
    })

    expect(yield* observe()).toEqual(decodeState(trace.states[0]!.state))

    let caughtMutantDrift = false
    for (const [index, step] of trace.states.slice(1).entries()) {
      const stepNumber = index + 1
      const expected = decodeState(step.state)
      switch (step.action) {
        case '': break
        case 'submitDraft': {
          const minor = picked(step.picks.minor)
          if (typeof minor !== 'boolean') throw new Error('Expected boolean minor pick at step ' + stepNumber)
          intendedRisk = minor ? 'Minor' : 'Major'
          const existing = state.proposals.get(proposalKey)
          if (!existing) {
            const committed = yield* cliProposal(journal, state, {
              ...proposalLine, move: 'submit', input: { subject: { _tag: 'Fix', task: taskKey }, value: fixDirection(1) },
            }, byPipeline)
            expect(committed.following).toEqual([])
            state = committed.state
          } else {
            expect(existing.phase).toMatchObject({ _tag: 'Drafting', feedback: { _tag: 'Owner' } })
            expect(existing.returnedAfterMajor._tag).toBe('Present')
            // A fix returned by the owner requires a fresh assessment before resubmitting.
            const unassessed = yield* Effect.result(cliProposal(journal, state, {
              ...proposalLine, move: 'submit', input: { value: fixDirection(2) },
            }, byPipeline))
            expect(Result.getOrThrow(Result.flip(unassessed)).code).toBe('Stale')
            const reassessed = yield* assessGuidance(journal, state.read)
            const committed = yield* cliProposal(journal, reassessed.state, {
              ...proposalLine, move: 'submit', input: { value: fixDirection(2) },
            }, byPipeline)
            expect(committed.following).toEqual([])
            state = committed.state
          }
          const submitted = state.proposals.get(proposalKey)
          if (!submitted) throw new Error('Expected submitted fix proposal at step ' + stepNumber)
          expect(submitted.phase).toMatchObject({ _tag: 'Reviewing', assignment: { _tag: 'Waiting' } })
          expect(proposalChangeMajor(state, journalGuidance(journal).snapshot(), submitted)).toBeUndefined()
          expect(hasOwnerWait(state)).toBe(false)
          break
        }
        case 'hold': {
          const draft = state.proposals.get(proposalKey)
          const live = state.sessions.get(session.key)
          if (!draft || draft.phase._tag !== 'Reviewing' || draft.phase.assignment._tag !== 'Waiting' || live?._tag !== 'Live')
            throw new Error('Expected waiting fix review at step ' + stepNumber)
          const assigned = yield* assignProposalReview(journal, draft, live, state.read)
          const authority = { _tag: 'Review' as const, session: live, ...proposalLine, queuedIn: draft.changedIn }
          const risk = intendedRisk === 'Minor' ? minorRisk : majorRisk('The change is Major.')
          const beforeReview = assigned.state.read
          const outcome = yield* Effect.result(cliProposal(journal, assigned.state, {
            ...proposalLine, move: 'review', input: { findings: evidence('Holds', 'Direction'), risk },
          }, authority))

          if (kind === 'mutant' && expected.sentBack && expected.proposal.tag === 'Accepted' && !expected.ownerAccepted) {
            expect(Result.isFailure(outcome)).toBe(true)
            if (Result.isFailure(outcome)) {
              expect(outcome.failure.code).toBe('InvalidInput')
              expect(String(outcome.failure.why)).toContain(
                'Judge this change Major: the owner sent back a Major change, so its next review must be Major.')
            }
            expect(yield* journal.eventsAfter(beforeReview)).toEqual([])
            const after = yield* readOpenProject(journal)
            expect(after.proposals.get(proposalKey)?.phase._tag).toBe('Reviewing')
            expect(after.proposals.get(proposalKey)?.returnedAfterMajor._tag).toBe('Present')
            expect(after.tasks.get(taskKey)?.phase._tag).toBe('Raised')
            expect(hasOwnerWait(after)).toBe(false)
            const actual = yield* observe()
            expect(actual).toEqual({
              proposal: { tag: 'ProposalReview', value: { draft: 2, review: 'Assigned' } },
              major: true,
              sentBack: true,
              ownerAccepted: false,
            })
            expect(actual).not.toEqual(expected)
            expect(stepNumber).toBe(trace.states.length - 1)
            caughtMutantDrift = true
            return
          }

          const reviewed = Result.getOrThrow(outcome)
          state = reviewed.state
          if (intendedRisk === 'Minor') {
            expect(reviewed.following.map(({ move }) => move)).toEqual(['applyFix'])
            expect(state.proposals.get(proposalKey)?.phase._tag).toBe('Accepted')
            expect(state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
            expect(hasOwnerWait(state)).toBe(false)
          } else {
            expect(reviewed.following).toEqual([])
            expect(state.proposals.get(proposalKey)?.phase).toMatchObject({
              _tag: 'WaitingForOwner', review: { _tag: 'Reviewed', risk: { _tag: 'Major' } },
            })
            expect(state.tasks.get(taskKey)?.phase._tag).toBe('Raised')
            expect(hasOwnerWait(state)).toBe(true)
          }
          break
        }
        case 'ownerSendBack': {
          expect(hasOwnerWait(state)).toBe(true)
          const returned = yield* cliProposal(journal, state, { ...proposalLine, move: 'sendBack', input: { why } })
          state = returned.state
          expect(state.proposals.get(proposalKey)?.phase).toMatchObject({
            _tag: 'Drafting', feedback: { _tag: 'Owner', why },
          })
          expect(state.proposals.get(proposalKey)?.returnedAfterMajor._tag).toBe('Present')
          expect(hasOwnerWait(state)).toBe(false)
          break
        }
        case 'ownerAccept': {
          expect(hasOwnerWait(state)).toBe(true)
          const accepted = yield* cliProposal(journal, state, { ...proposalLine, move: 'accept', input: {} })
          expect(accepted.following.map(({ move }) => move)).toEqual(['applyFix'])
          state = accepted.state
          expect(state.proposals.get(proposalKey)?.phase._tag).toBe('Accepted')
          expect(state.tasks.get(taskKey)?.phase._tag).toBe('Sent')
          expect(state.tasks.get(taskKey)?.direction).toMatchObject({ number: 2, value: fixDirection(2) })
          expect(hasOwnerWait(state)).toBe(false)
          break
        }
        default: throw new Error('Unknown fixJudgement action: ' + step.action)
      }

      const actual = yield* observe()
      if (kind === 'mutant' && expected.sentBack && !expected.major && expected.proposal.tag === 'ProposalReview') {
        // The mutant downgraded `major` during `submitDraft`; the real engine does not carry
        // risk on `submit` and keeps `returnedAfterMajor: Present` until `hold` refuses Minor.
        expect(actual).toEqual({ ...expected, major: true })
        expect(actual).not.toEqual(expected)
      } else {
        expect(actual).toEqual(expected)
      }
    }

    if (kind === 'mutant') expect(caughtMutantDrift).toBe(true)
    if (kind === 'success') {
      expect(yield* observe()).toEqual({
        proposal: { tag: 'Accepted', value: 1 },
        major: false,
        sentBack: false,
        ownerAccepted: false,
      })
    }
    if (kind === 'fault') {
      expect(yield* observe()).toEqual({
        proposal: { tag: 'Accepted', value: 2 },
        major: true,
        sentBack: true,
        ownerAccepted: true,
      })
    }
  })))),
  30_000,
)
