// Bridge for registered model check `onboardingAccept`:
// Accept and activate accepts every waiting onboarding draft and enters Activating in one
// append; no lone draft acceptance ever leaves partial acceptance in Onboarding.
// Verifies both direct `Proposal.accept` and host-relayed `Act.Accept` refusals on `fault`
// and `mutant` traces, and both `Project.Onboarding.next` and host-relayed `Act.Start`
// atomic acceptance on `success`.
import { expect, test } from 'bun:test'
import { join, resolve } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import {
  create, open, ownerInput, session, staff, startFixtureSession, startSession, withJournal,
} from '../../../../src/store/project.probe.ts'
import { cliProposal, direction } from '../../../../src/store/proposal.probe.ts'
import { Authority, submit } from '../../../actions/project.ts'
import { observeSession, readOpenProject } from '../../../actions/staff-session.ts'
import {
  Markdown, ProposalKey, ProposalValue, RelayedActKey, StaffSessionKey,
  boundHostSession, staffedIn, type LiveSession, type Of, type Project,
} from '../../../schema/project.ts'
import type { Journal } from '../../../services/project.ts'
import { expectConsistent } from './derivation.probe.ts'
import { integer, readTrace, registeredChecks } from './driver.ts'
import { picked } from './itf.probe.ts'

const root = resolve(import.meta.dir, '../../../..')
const fixtures = join(import.meta.dir, 'traces')
const check = 'onboardingAccept'
const kinds = ['success', 'fault', 'mutant'] as const

const draftKeys: ReadonlyMap<number, Of<typeof ProposalKey>> = new Map([
  [1, ProposalKey.make('proposal:onboarding-direction')],
  [2, ProposalKey.make('proposal:onboarding-checker')],
])
const checkerRole = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', change: {
    _tag: 'Added', name: 'Checker', icon: 'https://example.test/icons/checker.svg',
    summary: { lead: 'Checks the result against the direction.', points: ['It names every unmet check.'] },
    introduction: 'Read every result before it is accepted.', duties: ['Check the result'],
  },
})
const boundHostKey = StaffSessionKey.make('session:' + '2'.repeat(32))

const ModelState = Schema.Struct({
  record: Schema.Struct({
    phase: Schema.Literals(['Onboarding', 'Activating', 'Started', 'RollingBack']),
  }),
  waiting: Schema.Array(Schema.Number),
  accepted: Schema.Array(Schema.Number),
  refused: Schema.Boolean,
})
type Observation = Readonly<{
  readonly phase: 'Onboarding' | 'Activating' | 'Started' | 'RollingBack'
  readonly waiting: readonly number[]
  readonly accepted: readonly number[]
  readonly refused: boolean
}>
const decodeState = (raw: unknown): Observation => {
  const parsed = Schema.decodeUnknownSync(ModelState)(raw)
  return {
    phase: parsed.record.phase,
    waiting: parsed.waiting,
    accepted: parsed.accepted,
    refused: parsed.refused,
  }
}

const traceOf = (kind: (typeof kinds)[number]) =>
  readTrace(join(fixtures, check + '-' + kind + '.itf.json.gz'), check, kind)

const setupOnboarding = (path: string) => Effect.gen(function* () {
  const journal = yield* open(path)
  const opened = yield* create(journal)
  const live = yield* startFixtureSession(journal, opened.state)
  const hostSession = live.state.sessions.get(session.key)
  if (hostSession?._tag !== 'Live') throw new Error('Expected live onboarding host session')
  let state: Project = live.state
  for (const [id, value] of [[1, direction], [2, checkerRole]] as const) {
    const key = draftKeys.get(id)!
    const line = { line: 'Proposal' as const, key }
    const drafted = yield* cliProposal(journal, state, {
      ...line, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
    })
    const submitted = yield* cliProposal(journal, drafted.state, {
      ...line, move: 'submit', input: { value },
    })
    expect(submitted.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    state = submitted.state
  }
  expect(state.phase._tag).toBe('Onboarding')
  return { journal, state, hostSession }
})

const observe = (journal: Journal, refused: boolean): Effect.Effect<Observation, unknown> =>
  Effect.gen(function* () {
    const project = yield* readOpenProject(journal)
    expectConsistent(project)
    const waiting: number[] = []
    const accepted: number[] = []
    for (const [id, key] of draftKeys) {
      const phase = project.proposals.get(key)?.phase._tag
      if (phase === 'WaitingForOwner') waiting.push(id)
      if (phase === 'Accepted') accepted.push(id)
    }
    return { phase: project.phase._tag, waiting, accepted, refused }
  })

const relayFromHost = (
  journal: Journal, hostSession: LiveSession, read: Project['read'],
  key: Of<typeof RelayedActKey>, words: string,
  move: { readonly _tag: 'Start' } | { readonly _tag: 'Accept'; readonly proposal: Of<typeof ProposalKey> },
) => submit(journal, {
  read, line: 'Act', key, move: 'relay',
  input: { words: Markdown.make(words), move },
}).pipe(Effect.provideService(Authority, {
  actor: Effect.succeed({ _tag: 'Host' as const, session: hostSession }),
}))

const activateHost = (journal: Journal, state: Project) => Effect.gen(function* () {
  const ended = yield* observeSession(journal, state, session.key, 'Ended')
  const started = yield* startSession(journal, ended.state, {
    key: boundHostKey, staff: staff.key, address: session.address, staffedIn: staffedIn(ended.state),
  })
  expect(started.state.phase._tag).toBe('Started')
  expect(boundHostSession(started.state)?.key).toBe(boundHostKey)
  return started.state
})

test('onboardingAccept is registered with all three witness fixtures', () => {
  expect(registeredChecks(root)).toContain(check)
  expect(new Set(kinds.map((kind) => traceOf(kind).modelRevision)).size).toBe(1)
})

for (const kind of kinds) test(`${check} witness — ${kind}`, () =>
  withJournal((ownerPath) =>
    withJournal((relayPath) =>
      Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const trace = traceOf(kind)
        // Drive both owner-submitted `Project.Onboarding.next` and host-relayed `Act.Start`
        // across the trace on independent journals.
        const ownerRun = yield* setupOnboarding(ownerPath)
        const relayRun = yield* setupOnboarding(relayPath)
        let ownerState = ownerRun.state
        let relayState = relayRun.state
        let refused = false

        const initial = decodeState(trace.states[0]!.state)
        expect(yield* observe(ownerRun.journal, refused)).toEqual(initial)
        expect(yield* observe(relayRun.journal, refused)).toEqual(initial)

        let caughtMutantDrift = false
        for (const [index, step] of trace.states.slice(1).entries()) {
          const expected = decodeState(step.state)
          switch (step.action) {
            case '': break
            case 'acceptAndActivate': {
              // Path 1: owner submits Project.Onboarding.next ("Accept and activate").
              const ownerCommitted = yield* ownerInput(ownerRun.journal, {
                read: ownerState.read, line: 'Project', move: 'next', input: { files: [] },
              })
              const ownerBatch = [ownerCommitted.event, ...ownerCommitted.following]
              for (const key of draftKeys.values())
                expect(ownerBatch.some((event) =>
                  event.line === 'Proposal' && event.key === key && event.move === 'accept')).toBe(true)
              expect(ownerBatch.some((event) =>
                event.line === 'Project' && event.from === 'Onboarding' && event.move === 'next')).toBe(true)
              ownerState = ownerCommitted.state

              // Path 2: live onboarding host relays Act.Start.
              const startKey = RelayedActKey.make('act:onboarding-start')
              const relayCommitted = yield* relayFromHost(
                relayRun.journal, relayRun.hostSession, relayState.read,
                startKey, 'Accept and activate the onboarding drafts.', { _tag: 'Start' },
              )
              for (const key of draftKeys.values())
                expect(relayCommitted.following.some((event) =>
                  event.line === 'Proposal' && event.key === key && event.move === 'accept')).toBe(true)
              expect(relayCommitted.following.some((event) =>
                event.line === 'Project' && event.from === 'Onboarding' && event.move === 'next')).toBe(true)
              expect(relayCommitted.state.acts.get(startKey)?.phase._tag).toBe('Applied')
              relayState = relayCommitted.state
              break
            }
            case 'acceptDraft': {
              const draftId = integer(picked(step.picks.draft))
              const key = draftKeys.get(draftId)
              if (!key) throw new Error('Unexpected onboarding draft pick: ' + draftId)

              // Path 1: direct owner `Proposal.accept` on one onboarding draft while Onboarding.
              const ownerBefore = ownerState.read
              const direct = yield* Effect.result(ownerInput(ownerRun.journal, {
                read: ownerState.read, line: 'Proposal', key, move: 'accept', input: {},
              }))
              expect(Result.isFailure(direct)).toBe(true)
              if (Result.isFailure(direct)) {
                expect(direct.failure.code).toBe('WrongMove')
                expect(String(direct.failure.why)).toContain('Onboarding drafts are accepted together')
              }
              expect(yield* ownerRun.journal.eventsAfter(ownerBefore)).toEqual([])

              // Path 2: host-relayed `Act.Accept` on one onboarding draft while Onboarding.
              const relayBefore = relayState.read
              const relayed = yield* Effect.result(relayFromHost(
                relayRun.journal, relayRun.hostSession, relayState.read,
                RelayedActKey.make(`act:lone-accept-${draftId}-${index}`),
                'Accept this onboarding draft alone.',
                { _tag: 'Accept', proposal: key },
              ))
              expect(Result.isFailure(relayed)).toBe(true)
              if (Result.isFailure(relayed)) {
                expect(relayed.failure.code).toBe('InvalidInput')
                expect(String(relayed.failure.why)).toContain('Onboarding drafts are accepted together')
              }
              expect(yield* relayRun.journal.eventsAfter(relayBefore)).toEqual([])

              if (Result.isFailure(direct) && Result.isFailure(relayed)) refused = true

              if (kind === 'mutant') {
                // The unguarded mutant accepts the single draft while staying in Onboarding.
                // Both real engine paths refuse it, keeping all drafts waiting and diverging
                // from the mutant's state.
                const ownerActual = yield* observe(ownerRun.journal, refused)
                const relayActual = yield* observe(relayRun.journal, refused)
                expect(expected).toMatchObject({ phase: 'Onboarding', refused: false })
                expect(expected.accepted).toContain(draftId)
                expect(ownerActual).toEqual({ phase: 'Onboarding', waiting: [1, 2], accepted: [], refused: true })
                expect(relayActual).toEqual({ phase: 'Onboarding', waiting: [1, 2], accepted: [], refused: true })
                expect(ownerActual).not.toEqual(expected)
                expect(relayActual).not.toEqual(expected)
                expect(index + 2).toBe(trace.states.length)
                caughtMutantDrift = true
                return
              }
              break
            }
            case 'activate': {
              ownerState = yield* activateHost(ownerRun.journal, ownerState)
              relayState = yield* activateHost(relayRun.journal, relayState)
              break
            }
            default: throw new Error('Unknown onboardingAccept action: ' + step.action)
          }
          expect(yield* observe(ownerRun.journal, refused)).toEqual(expected)
          expect(yield* observe(relayRun.journal, refused)).toEqual(expected)
        }

        if (kind === 'mutant') expect(caughtMutantDrift).toBe(true)
        if (kind === 'success') {
          const done: Observation = { phase: 'Started', waiting: [], accepted: [1, 2], refused: false }
          expect(yield* observe(ownerRun.journal, refused)).toEqual(done)
          expect(yield* observe(relayRun.journal, refused)).toEqual(done)
        }
        if (kind === 'fault') {
          const kept: Observation = { phase: 'Onboarding', waiting: [1, 2], accepted: [], refused: true }
          expect(yield* observe(ownerRun.journal, refused)).toEqual(kept)
          expect(yield* observe(relayRun.journal, refused)).toEqual(kept)
        }
      })))),
  ),
  30_000,
)
