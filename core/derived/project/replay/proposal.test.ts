import { expect, test } from 'bun:test'
import { dirname, join, resolve } from 'node:path'
import { Effect, Result } from 'effect'
import { launchNextReview, type Reviews } from '../../../../adapters/live/proposal.ts'
import { openPageProject, receiveProjectPayload } from '../../../../adapters/web/app/project-state.ts'
import { projectEvents, projectSnapshot } from '../../../../adapters/web/project.ts'
import { startSession, create, open, session, staff, startFixtureSession, withJournal } from '../../../../src/store/project.probe.ts'
import { cliProposal, direction, evidence, majorRisk, minorRisk } from '../../../../src/store/proposal.probe.ts'
import { activateTasks } from '../../../../src/store/task.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../../../src/store/question.probe.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import { ownerProposals } from '../review.ts'
import { proposalText, staffedIn, EventNumber, ProposalKey, StaffSessionKey, type Of, type LiveSession } from '../../../schema/project.ts'
import { readPosition } from '../../../state/project.ts'
import { readTrace, registeredChecks } from './driver.ts'
import { replayWorkProposalReview } from './proposal.ts'

const check = 'workProposalReview'
const kinds = ['success', 'fault', 'mutant'] as const
const fixtures = join(import.meta.dir, 'traces')
const key = ProposalKey.make('proposal:document')
const line = { line: 'Proposal', key } as const
const second = { ...session, key: StaffSessionKey.make('session:2') }

test('work proposal review is registered with all three witness fixtures', () => {
  expect(registeredChecks(resolve(import.meta.dir, '../../../..'))).toContain(check)
  expect(new Set(kinds.map((kind) => readTrace(join(fixtures, check + '-' + kind + '.itf.json.gz'), check, kind).modelRevision)).size).toBe(1)
})

test('an onboarding proposal reaches the owner with review None and no fresh child', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const draft = { ...line, move: 'open', input: { subject: { _tag: 'Onboarding' as const }, previous: { _tag: 'None' as const }, value: direction } }
    const openedProposal = yield* cliProposal(journal, live.state, draft, staffAuthorityOf())
    const submitted = yield* cliProposal(journal, openedProposal.state,
      { ...line, move: 'submit', input: { value: direction } }, staffAuthorityOf())
    expect(submitted.state.proposals.get(key)?.phase).toMatchObject({
      _tag: 'WaitingForOwner', review: { _tag: 'None' },
    })
    expect(yield* launchNextReview(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void, open: () => Effect.void,
    })).toBeNull()
    // The owner sends it back; the next submit still waits direct with no review facts.
    const returned = yield* cliProposal(journal, submitted.state,
      { ...line, move: 'sendBack', input: { why: 'Say less.' } })
    const again = yield* cliProposal(journal, returned.state,
      { ...line, move: 'submit', input: { value: direction } }, staffAuthorityOf())
    expect(again.state.proposals.get(key)?.phase).toMatchObject({
      _tag: 'WaitingForOwner', review: { _tag: 'None' },
    })
  }))),
), 30_000)

for (const kind of kinds) test('work proposal review — ' + kind, () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const live = yield* startFixtureSession(journal, active)
    const acceptedDirection = [...active.proposals.values()].find((proposal) =>
      proposal.phase._tag === 'Accepted' && proposal.subject.value._tag === 'Direction')?.subject.value
    if (acceptedDirection?._tag !== 'Direction') throw new Error('Missing the accepted direction')
    const value = acceptedDirection
    const purpose = `"brief": ${JSON.stringify(value.brief)}`
    const purposeLine = proposalText(value).split('\n').findIndex((line) => line.includes(purpose)) + 1
    const misplaced = { _tag: 'Quote', file: 'proposal.json', lines: { first: purposeLine, last: purposeLine }, text: purpose }
    yield* cliProposal(journal, live.state, { line: 'Proposal', key, move: 'open', input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } }, staffAuthorityOf())
    const snapshot = yield* projectSnapshot(journal)
    const page = Result.getOrThrow(openPageProject(yield* Effect.promise(() => snapshot.json()), () => {}))
    const trace = readTrace(join(fixtures, check + '-' + kind + '.itf.json.gz'), check, kind)
    const runs = new Map<number, { session: LiveSession; queuedIn: Of<typeof EventNumber> }>()
    const observed = new Map<Of<typeof EventNumber>, number>()
    let lifetime = 1
    const project = () => Effect.runPromise(readOpenProject(journal))
    const provider: Reviews = { reconcile: () => Effect.void, open: () => Effect.void }
    const launch = launchNextReview(dirname(dirname(path)), journal, provider)
    yield* Effect.promise(() => replayWorkProposalReview(trace, kind, {
      submit: async () => {
        const view = await project()
        await Effect.runPromise(cliProposal(journal, view, { ...line, move: 'submit', input: { value } },
          staffAuthorityOf(lifetime === 1 ? session : second)))
      },
      launch: async (expected) => {
        const assigned = await Effect.runPromise(launch)
        const phase = assigned?.state.proposals.get(key)?.phase
        if (!assigned || phase?._tag !== 'Reviewing' || phase.assignment._tag !== 'Assigned') throw new Error('Missing fresh review')
        const current = assigned.state.sessions.get(expected === 1 ? session.key : second.key)
        if (current?._tag !== 'Live') throw new Error('Missing live review session')
        runs.set(expected + 1, { session: current, queuedIn: phase.assignment.queuedIn })
        observed.set(phase.assignment.queuedIn, expected + 1)
      },
      exit: async () => {
        await Effect.runPromise(observeSession(journal, await project(), session.key, 'Ended'))
      },
      recover: async () => {
        const view = await project()
        await Effect.runPromise(startSession(journal, view, { key: second.key, staff: staff.key, address: second.address, staffedIn: staffedIn(view) }))
        lifetime = 2
      },
      report: async (source, child, holds, risk) => {
        const view = await project()
        const entry = runs.get(child) ?? { session: source === 1 ? session : second, queuedIn: EventNumber.make(1) }
        const passing = evidence('Holds')
        const facts = holds ? passing : { ...passing, outcomes: passing.outcomes.map((outcome) =>
          outcome.criterion.name === 'D10 Guidance placement' ? { ...outcome, _tag: 'Breaks', evidence: misplaced } : outcome) }
        const outcome = await Effect.runPromise(Effect.result(cliProposal(journal, view, {
          ...line, move: 'review', input: { facts, risk: risk === 'Minor' ? minorRisk : majorRisk() },
        }, { _tag: 'Review', ...line, ...entry })))
        if (Result.isSuccess(outcome)) return 'Committed'
        expect(outcome.failure.code).toBe('RetiredSession')
        expect((await project()).read).toBe(view.read)
        return 'RetiredSession'
      },
      accept: async (actor) => {
        const view = await project()
        const outcome = await Effect.runPromise(Effect.result(cliProposal(journal, view, { ...line, move: 'accept', input: {} }, actor === 9 ? ownerAuthority : staffAuthorityOf(lifetime === 1 ? session : second))))
        if (Result.isFailure(outcome)) {
          expect(['WrongActor', 'WrongMove']).toContain(outcome.failure.code)
          expect((await project()).read).toBe(view.read)
        }
      },
      observe: async () => {
        const view = await project()
        const response = await Effect.runPromise(projectEvents(journal, readPosition(page.current())))
        expect(Result.getOrThrow(receiveProjectPayload(page, await response.json()))).toEqual(view)
        const phase = view.proposals.get(key)?.phase
        if (!phase || phase._tag === 'Removed') throw new Error('Missing replay proposal')
        const sessionPhase = view.sessions.get(lifetime === 1 ? session.key : second.key)?._tag
        if (sessionPhase !== 'Live' && sessionPhase !== 'Ended') throw new Error('Missing replay lifetime')
        return {
          phase: phase._tag, lifetime, session: sessionPhase,
          child: phase._tag === 'Reviewing' && phase.assignment._tag === 'Assigned' ? observed.get(phase.assignment.queuedIn)! : 0,
          visible: phase._tag === 'Accepted' || ownerProposals(view).some((proposal) => proposal.key === key),
        }
      },
    }))
  }))),
))
