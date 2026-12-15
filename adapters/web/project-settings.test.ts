import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority, submit } from '../../core/actions/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import {
  Markdown, ProposalKey, Rationale, Refusal, RelayedActKey, settingsVersion, type Submission,
} from '../../core/schema/project.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import { create, open, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { settingsValue } from '../../src/store/proposal.probe.ts'
import { ownerAuthority } from '../../src/store/question.probe.ts'
import { projectSubmission } from './project.ts'

// The page's own submission: the checked HTTP handler under the owner's authority.
const postProject = (journal: Journal, input: Submission) => Effect.gen(function* () {
  const response = yield* projectSubmission(journal, new Request('http://localhost/project/submissions', {
    method: 'POST', body: JSON.stringify(input),
  })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }))
  const body = yield* Effect.promise(() => response.json())
  if (response.ok) return Result.succeed(yield* readOpenProject(journal))
  return Result.fail(Schema.decodeUnknownSync(Refusal)(body))
})

test('a Settings proposal opened and submitted during onboarding waits for the owner', () => withJournal((path) =>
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
      _tag: 'submit', move: 'submit', input: { value } })
    expect(Result.isSuccess(submitted)).toBe(true)
    const reviewed = yield* readOpenProject(journal)
    expect(reviewed.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    expect(settingsVersion(reviewed, journalGuidance(journal).snapshot())).toBeUndefined()
  }))),
))

// The page has no settings-draft remove control: the owner decides at the host, which relays
// Remove with the owner's words. A waiting Settings proposal ends Removed.
test('the host removes a waiting Settings proposal with the relayed Remove and the owner’s words', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const key = ProposalKey.make('proposal:settings-remove')
    const value = settingsValue(2, 5)
    const draft = yield* postProject(journal, { read: live.state.read, line: 'Proposal', key, _tag: 'open', move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
    expect(Result.isSuccess(draft)).toBe(true)
    if (Result.isFailure(draft)) return
    const submitted = yield* postProject(journal, { read: draft.success.read, line: 'Proposal', key,
      _tag: 'submit', move: 'submit', input: { value } })
    expect(Result.isSuccess(submitted)).toBe(true)
    if (Result.isFailure(submitted)) return
    const waiting = yield* readOpenProject(journal)
    const host = [...waiting.sessions.values()].find((held) => held._tag === 'Live')
    expect(host).toBeDefined()
    if (!host) return
    const words = Markdown.make('Remove that settings draft.')
    const actKey = RelayedActKey.make('act:settings-remove')
    const committed = yield* submit(journal, {
      read: waiting.read, line: 'Act', key: actKey, move: 'relay',
      input: { words, move: { _tag: 'Remove', proposal: key, why: Rationale.make('The owner does not want this change.') } },
    }).pipe(Effect.provideService(Authority, { actor: Effect.succeed({ _tag: 'Host', session: host } as const) }))
    expect(committed.event).toMatchObject({ line: 'Act', key: actKey, from: null, move: 'relay' })
    expect(committed.state.acts.get(actKey)?.words).toBe(words)
    expect(committed.state.proposals.get(key)?.phase._tag).toBe('Removed')
    expect(settingsVersion(committed.state, journalGuidance(journal).snapshot())).toBeUndefined()
  }))),
))
