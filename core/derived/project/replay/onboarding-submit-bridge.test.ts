// Bridge for registered model check `onboardingSubmit`:
// An onboarding proposal reaches the owner with review None; a work proposal only after a
// fresh review serves it. Direct-to-owner attempts on a work proposal are refused, and
// submitting a work proposal in a Started project routes through Reviewing rather than
// WaitingForOwner (catching the unguarded mutant).
import { expect, test } from 'bun:test'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { launchNextReview, type Reviews } from '../../../../adapters/live/proposal.ts'
import { create, open, startFixtureSession, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk } from '../../../../src/store/proposal.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../../../src/store/question.probe.ts'
import { activateTasks } from '../../../../src/store/task.probe.ts'
import type { AuthenticatedActor } from '../../../actions/project.ts'
import { readOpenProject } from '../../../actions/staff-session.ts'
import { ProposalKey, type Project } from '../../../schema/project.ts'
import { ownerProposals, proposalActions } from '../review.ts'
import { expectConsistent } from './derivation.probe.ts'
import { readTrace, registeredChecks } from './driver.ts'

const root = resolve(import.meta.dir, '../../../..')
const fixtures = join(import.meta.dir, 'traces')
const check = 'onboardingSubmit'
const kinds = ['success', 'fault', 'mutant'] as const
const onboardingKey = ProposalKey.make('proposal:onboarding')
const workKey = ProposalKey.make('proposal:work')
const onboardingLine = { line: 'Proposal', key: onboardingKey } as const
const workLine = { line: 'Proposal', key: workKey } as const

const ModelState = Schema.Struct({
  onboarding: Schema.Boolean,
  onboardingReviewNone: Schema.Boolean,
  work: Schema.Boolean,
  workReview: Schema.Boolean,
  workReviewing: Schema.Boolean,
  refused: Schema.Boolean,
  bad: Schema.Boolean,
})
type Observation = Schema.Schema.Type<typeof ModelState>
const decodeState = Schema.decodeUnknownSync(ModelState)

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(fixtures, check + '-' + kind + '.itf.json.gz'), check, kind)

test('onboardingSubmit is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => traceOf(kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () =>
  withJournal((onboardingPath) =>
    withJournal((workPath) =>
      Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const trace = traceOf(kind)
        // Project 1 stays in Onboarding phase with one open Drafting proposal.
        const onboardingJournal = yield* open(onboardingPath)
        const onboardingOpened = yield* create(onboardingJournal)
        const onboardingLive = yield* startFixtureSession(onboardingJournal, onboardingOpened.state)
        let onboardingState: Project = (yield* cliProposal(onboardingJournal, onboardingLive.state, {
          ...onboardingLine, move: 'open',
          input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction },
        }, staffAuthorityOf())).state
        expect(onboardingState.phase._tag).toBe('Onboarding')

        // Project 2 is activated (Started phase) with one open Drafting proposal.
        const workJournal = yield* open(workPath)
        const workOpened = yield* create(workJournal)
        const workActive = yield* activateTasks(workJournal, workOpened.state)
        const workLive = yield* startFixtureSession(workJournal, workActive)
        let workState: Project = (yield* cliProposal(workJournal, workLive.state, {
          ...workLine, move: 'open',
          input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction },
        }, staffAuthorityOf())).state
        expect(workState.phase._tag).toBe('Started')

        let refused = false
        const observe = (): Effect.Effect<Observation, unknown> => Effect.gen(function* () {
          const onb = yield* readOpenProject(onboardingJournal)
          const wrk = yield* readOpenProject(workJournal)
          expectConsistent(onb)
          expectConsistent(wrk)
          const onbProposal = onb.proposals.get(onboardingKey)
          const wrkProposal = wrk.proposals.get(workKey)
          if (!onbProposal || !wrkProposal) throw new Error('Missing replay proposals')
          const onbVisible = ownerProposals(onb).some(({ key }) => key === onboardingKey)
          const wrkVisible = ownerProposals(wrk).some(({ key }) => key === workKey)
          return {
            onboarding: onbProposal.phase._tag === 'WaitingForOwner' && onbVisible,
            onboardingReviewNone: onbProposal.phase._tag === 'WaitingForOwner' && onbProposal.phase.review._tag === 'None',
            work: wrkProposal.phase._tag === 'WaitingForOwner' && wrkVisible,
            workReview: wrkProposal.phase._tag === 'WaitingForOwner' && wrkProposal.phase.review._tag === 'Reviewed',
            workReviewing: wrkProposal.phase._tag === 'Reviewing',
            refused,
            bad: wrkProposal.phase._tag === 'WaitingForOwner' && wrkProposal.phase.review._tag === 'None',
          }
        })

        // Attempt to bypass fresh review on the Drafting work proposal.
        const attemptDirectWork = () => Effect.gen(function* () {
          const beforeRead = workState.read
          const workProposal = workState.proposals.get(workKey)
          if (!workProposal) throw new Error('Missing work proposal')
          expect(proposalActions(workState, workProposal).map(({ move }) => move)).not.toContain('accept')
          const directAccept = yield* Effect.result(cliProposal(
            workJournal, workState, { ...workLine, move: 'accept', input: {} }, ownerAuthority,
          ))
          expect(directAccept).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
          const directSendBack = yield* Effect.result(cliProposal(
            workJournal, workState, { ...workLine, move: 'sendBack', input: { why: 'Skip review.' } }, ownerAuthority,
          ))
          expect(directSendBack).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })
          const afterRead = (yield* readOpenProject(workJournal)).read
          expect(afterRead).toBe(beforeRead)
          if (Result.isFailure(directAccept) && Result.isFailure(directSendBack)) refused = true
        })

        expect(yield* observe()).toEqual(decodeState(trace.states[0]!.state))

        let caughtMutantDrift = false
        for (const [index, step] of trace.states.slice(1).entries()) {
          const expected = decodeState(step.state)
          switch (step.action) {
            case '': break
            case 'submitOnboarding': {
              const submitted = yield* cliProposal(onboardingJournal, onboardingState, {
                ...onboardingLine, move: 'submit', input: { value: direction },
              }, staffAuthorityOf())
              onboardingState = submitted.state
              // Onboarding proposals never queue a fresh child review.
              const reviewLaunch = yield* launchNextReview(dirname(dirname(onboardingPath)), onboardingJournal, {
                reconcile: () => Effect.void, open: () => Effect.void,
              })
              expect(reviewLaunch).toBeNull()
              break
            }
            case 'submitWork': {
              const submitted = yield* cliProposal(workJournal, workState, {
                ...workLine, move: 'submit', input: { value: direction },
              }, staffAuthorityOf())
              workState = submitted.state
              expect(workState.proposals.get(workKey)?.phase).toMatchObject({
                _tag: 'Reviewing', assignment: { _tag: 'Waiting' },
              })
              expect(ownerProposals(workState)).toEqual([])
              break
            }
            case 'reviewWork': {
              const launched: Extract<AuthenticatedActor, { _tag: 'Review' }>[] = []
              const provider: Reviews = {
                reconcile: () => Effect.void,
                open: (proposal, liveSession, _staff, queuedIn) => Effect.sync(() => {
                  launched.push({ _tag: 'Review', session: liveSession, line: 'Proposal', key: proposal.key, queuedIn })
                }),
              }
              const assigned = yield* launchNextReview(dirname(dirname(workPath)), workJournal, provider)
              if (!assigned || !launched[0]) throw new Error('Expected a fresh child review to launch')
              expect(assigned.event).toMatchObject({ ...workLine, from: 'Reviewing', move: 'assign' })
              const reviewMove = { ...workLine, move: 'review', input: { findings: evidence('Holds'), risk: majorRisk() } }
              // A non-reviewer cannot supply the review facts.
              expect(yield* Effect.result(cliProposal(workJournal, assigned.state, reviewMove, staffAuthorityOf())))
                .toMatchObject({ _tag: 'Failure', failure: { code: 'WrongActor' } })
              const reviewed = yield* cliProposal(workJournal, assigned.state, reviewMove, launched[0])
              workState = reviewed.state
              break
            }
            case 'tryDirectWork': {
              yield* attemptDirectWork()
              break
            }
            case 'submitWorkDirect': {
              // The unguarded mutant claims a Drafting work proposal jumps straight to the
              // owner unreviewed (`work: true, workReview: false, bad: true`). Verify the real
              // engine both refuses direct owner moves on the draft AND routes `submit` on a
              // Started project through Reviewing rather than WaitingForOwner.
              yield* attemptDirectWork()
              const submitted = yield* cliProposal(workJournal, workState, {
                ...workLine, move: 'submit', input: { value: direction },
              }, staffAuthorityOf())
              workState = submitted.state
              expect(workState.proposals.get(workKey)?.phase).toMatchObject({
                _tag: 'Reviewing', assignment: { _tag: 'Waiting' },
              })
              expect(ownerProposals(workState)).toEqual([])
              expect(yield* Effect.result(cliProposal(
                workJournal, workState, { ...workLine, move: 'accept', input: {} }, ownerAuthority,
              ))).toMatchObject({ _tag: 'Failure', failure: { code: 'WrongMove' } })

              const actual = yield* observe()
              expect(expected).toMatchObject({ work: true, workReview: false, workReviewing: false, bad: true })
              expect(actual).toEqual({
                onboarding: false, onboardingReviewNone: false,
                work: false, workReview: false, workReviewing: true,
                refused: true, bad: false,
              })
              expect(actual).not.toEqual(expected)
              expect(kind).toBe('mutant')
              expect(index + 2).toBe(trace.states.length)
              caughtMutantDrift = true
              return
            }
            default: throw new Error('Unknown onboardingSubmit action: ' + step.action)
          }
          expect(yield* observe()).toEqual(expected)
        }

        if (kind === 'mutant') expect(caughtMutantDrift).toBe(true)
        if (kind === 'success') {
          expect(yield* observe()).toEqual({
            onboarding: true, onboardingReviewNone: true,
            work: true, workReview: true, workReviewing: false,
            refused: false, bad: false,
          })
        }
        if (kind === 'fault') {
          expect(yield* observe()).toEqual({
            onboarding: true, onboardingReviewNone: true,
            work: true, workReview: true, workReviewing: false,
            refused: true, bad: false,
          })
        }
      })))),
  ),
  30_000,
)
