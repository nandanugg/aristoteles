import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import {
  ProposalKey, Refusal, settingsVersion, type Submission,
} from '../../core/schema/project.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import { create, open, session, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, settingsValue } from '../../src/store/proposal.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { projectSubmission } from './project.ts'
import { settingsDraft, settingsRemove } from './app/project-gear.ts'

// The page's own submission: the checked HTTP handler under the owner's authority.
const postProject = (journal: Journal, input: Submission) => Effect.gen(function* () {
  const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
    method: 'POST', body: JSON.stringify(input),
  })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }))
  const body = yield* Effect.promise(() => response.json())
  if (response.ok) return Result.succeed(yield* readOpenProject(journal))
  return Result.fail(Schema.decodeUnknownSync(Refusal)(body))
})
const pageSubmit = (journal: Journal) => (input: Submission) =>
  Effect.runPromise(postProject(journal, input))

test('a Settings proposal opened during onboarding keeps its owner submission path', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const key = ProposalKey.make('proposal:settings')
    const value = settingsValue(2, 5)
    const draft = yield* postProject(journal, { read: live.state.read, line: 'Proposal', key, _tag: 'open', move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
    expect(Result.isSuccess(draft)).toBe(true)
    if (Result.isFailure(draft)) return
    const submitted = yield* postProject(journal, { read: draft.success.read, line: 'Proposal', key,
      _tag: 'submit', move: 'submit', input: { value, risk: { _tag: 'None' } } })
    expect(Result.isSuccess(submitted)).toBe(true)
    const reviewed = yield* readOpenProject(journal)
    expect(reviewed.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    expect(settingsVersion(reviewed, journalGuidance(journal).snapshot())).toBeUndefined()
  }))),
))

// The host has no relayed remove act; the owner removes a staff's unsubmitted Settings draft
// with the existing checked Proposal remove through the page's owner submission path.
test('the owner removes a staff Settings draft with the checked Proposal remove move', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const key = ProposalKey.make('proposal:settings-staff-draft')
    const line = { line: 'Proposal', key } as const
    const staffAuth = staffAuthorityOf(session)
    yield* cliProposal(journal, live.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: settingsValue(2, 5),
    } }, staffAuth)
    const blocked = yield* readOpenProject(journal)
    expect(blocked.proposals.get(key)?.phase._tag).toBe('Drafting')
    expect(blocked.proposals.get(key)?.proposer._tag).toBe('Session')
    expect(settingsDraft(blocked)?.key).toBe(key)
    const refused = yield* Effect.result(cliProposal(journal, blocked, { ...line, move: 'remove', input: {} }, staffAuth))
    expect(Result.isFailure(refused) && refused.failure.code).toBe('WrongActor')
    const failure = yield* Effect.promise(() => settingsRemove(blocked, pageSubmit(journal)))
    expect(failure).toBeNull()
    const removed = yield* readOpenProject(journal)
    expect(removed.proposals.get(key)?.phase._tag).toBe('Removed')
    expect(settingsDraft(removed)).toBeUndefined()
  }))),
))
