import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { approvedProposals } from '../../core/schema/project.ts'
import {
  ProposalKey, Refusal, settingsOf, settingsVersion, type Of, type Project, type Submission,
} from '../../core/schema/project.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import { create, open, session, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, evidence, settingsValue } from '../../src/store/proposal.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { ownerAuthority, staffAuthorityOf } from '../../src/store/question.probe.ts'
import { projectSubmission } from './project.ts'
import { settingsDraft, settingsProposal, settingsRemove, settingsSubmit } from './app/project-gear.ts'

const form = (retryLimit: string, hostWait: string) => {
  const fields = new FormData()
  fields.set('retryLimit', retryLimit)
  fields.set('hostWait', hostWait)
  return fields
}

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

test('the gear decodes the two settings inputs as a checked Settings value', () => {
  expect(Result.getOrThrow(settingsProposal(form('2', '5')))).toEqual(settingsValue(2, 5))
  expect(Result.isFailure(settingsProposal(form('', '5')))).toBe(true)
  expect(Result.isFailure(settingsProposal(form('-1', '5')))).toBe(true)
  expect(Result.isFailure(settingsProposal(form('many', '5')))).toBe(true)
  expect(Result.isFailure(settingsProposal(form('2', '0')))).toBe(true)
  expect(Result.isFailure(settingsProposal(form('2', '1.5')))).toBe(true)
  expect(Result.isSuccess(settingsProposal(form('2', '1')))).toBe(true)
})

test('the page opens and submits a settings proposal; nothing changes before the owner accepts it', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const post = (input: Submission) => postProject(journal, input)
    const key = ProposalKey.make('proposal:settings')
    const value = settingsValue(2, 5)
    const openInput = { _tag: 'Onboarding' as const }
    const draft = yield* post({ read: live.state.read, line: 'Proposal', key, move: 'open',
      input: { subject: openInput, previous: { _tag: 'None' }, value } })
    expect(Result.isSuccess(draft)).toBe(true)
    if (Result.isFailure(draft)) return
    const submitted = yield* post({ read: draft.success.read, line: 'Proposal', key, move: 'submit', input: { value, risk: { _tag: 'None' } } })
    expect(Result.isSuccess(submitted)).toBe(true)
    const reviewed = yield* readOpenProject(journal)
    expect(reviewed.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    expect(reviewed.proposals.get(key)?.subject.value).toMatchObject({ _tag: 'Settings', retryLimit: 2, hostWait: 5 })
    // A submitted proposal still changes nothing until the owner accepts it.
    expect(settingsVersion(reviewed, journalGuidance(journal).snapshot())).toBeUndefined()
    expect(Number(settingsOf(reviewed, journalGuidance(journal).snapshot()).retryLimit)).toBe(1)
  }))),
))

// The equal-value dead end: a Settings draft (3, 5) based on version 1 is sent back; another
// Settings proposal with the same value is accepted first, so the draft now equals the current
// settings version 2 while its basis still points at version 1. The gear edits it to a new value;
// Drafting.submit re-bases it on version 2, the host passes it, and the owner accept stores the
// edit. Activation is no longer blocked.
test('the gear re-bases an equal-value settings draft and acceptance stores the edit', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    // A post-activation settings change keeps the fresh review path.
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const initialKey = ProposalKey.make('proposal:settings-initial')
    const draftKey = ProposalKey.make('proposal:settings-draft')
    const laterKey = ProposalKey.make('proposal:settings-later')
    const line = (key: Of<typeof ProposalKey>) => ({ line: 'Proposal', key } as const)
    const openAndSubmit = (state: Project, key: Of<typeof ProposalKey>, setting: ReturnType<typeof settingsValue>) =>
      Effect.gen(function* () {
        const opened = yield* cliProposal(journal, state, { ...line(key), move: 'open', input: {
          subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: setting,
        } })
        return yield* cliProposal(journal, opened.state, { ...line(key), move: 'submit', input: { value: setting, risk: { _tag: 'None' } } })
      })
    const review = (state: Project, key: Of<typeof ProposalKey>, verdict: 'Holds' | 'Breaks') => Effect.gen(function* () {
      const proposal = state.proposals.get(key)
      if (!proposal) return yield* Effect.die('missing settings proposal')
      const assigned = yield* assignProposalReview(journal, proposal, session, state.read)
      return yield* cliProposal(journal, assigned.state, { ...line(key), move: 'review',
        input: { facts: evidence(verdict, 'Settings') } },
        { _tag: 'Review', session, ...line(key), queuedIn: proposal.changedIn })
    })
    const acceptedVersion = (state: Project, key: Of<typeof ProposalKey>) => {
      const phase = state.proposals.get(key)?.phase
      if (phase?._tag !== 'Accepted') throw new Error('Expected an accepted settings proposal')
      return { number: phase.number, acceptedIn: phase.acceptedIn }
    }
    // Version 1 (2, 5) is accepted. The draft and the other proposal both change it to (3, 5).
    const initial = yield* openAndSubmit(live.state, initialKey, settingsValue(2, 5))
    const initialReview = yield* review(initial.state, initialKey, 'Holds')
    const initialAccepted = yield* cliProposal(journal, initialReview.state, { ...line(initialKey), move: 'accept', input: {} })
    const versionOne = acceptedVersion(initialAccepted.state, initialKey)
    const draftValue = settingsValue(3, 5)
    const draft = yield* openAndSubmit(initialAccepted.state, draftKey, draftValue)
    const sentBack = yield* review(draft.state, draftKey, 'Breaks')
    const later = yield* openAndSubmit(sentBack.state, laterKey, settingsValue(3, 5))
    const laterReview = yield* review(later.state, laterKey, 'Holds')
    const laterAccepted = yield* cliProposal(journal, laterReview.state, { ...line(laterKey), move: 'accept', input: {} })
    const versionTwo = acceptedVersion(laterAccepted.state, laterKey)
    const blocked = laterAccepted.state
    expect(settingsOf(blocked, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 3, hostWait: 5 })
    const pending = settingsDraft(blocked)
    expect(pending?.key).toBe(draftKey)
    expect(pending?.subject.value).toMatchObject({ _tag: 'Settings', retryLimit: 3, hostWait: 5 })
    // The draft's basis is still version 1, not the version 2 that made its value current.
    expect(pending?.basis).toMatchObject({ _tag: 'Version', version: {
      kind: 'Settings', name: 'settings', number: versionOne.number,
    } })
    expect(approvedProposals(blocked, journalGuidance(journal).snapshot())).toBeNull()
    // The gear's edit re-bases the draft on version 2 and reaches Reviewing.
    const failure = yield* Effect.promise(() => settingsSubmit(blocked, form('4', '5'), pageSubmit(journal)))
    expect(failure).toBeNull()
    const sent = yield* readOpenProject(journal)
    expect(sent.proposals.get(draftKey)?.phase._tag).toBe('Reviewing')
    expect(sent.proposals.get(draftKey)?.subject.value).toMatchObject({ retryLimit: 4, hostWait: 5 })
    expect(sent.proposals.get(draftKey)?.basis).toMatchObject({ _tag: 'Version', version: {
      kind: 'Settings', name: 'settings', number: versionTwo.number,
    } })
    const settingsLines = [...sent.proposals.values()].filter(({ subject }) => subject.value._tag === 'Settings')
    expect(settingsLines.map(({ key }) => String(key)))
      .toEqual([String(initialKey), String(draftKey), String(laterKey)])
    // The host passes the edited draft; the owner accepts it on the page and the edit is stored.
    const edited = sent.proposals.get(draftKey)
    if (edited?.phase._tag !== 'Reviewing') return yield* Effect.die('the edited draft must be reviewing')
    const reassigned = yield* assignProposalReview(journal, edited, session, sent.read)
    yield* cliProposal(journal, reassigned.state, { ...line(draftKey), move: 'review',
      input: { facts: evidence('Holds', 'Settings') } },
      { _tag: 'Review', session, ...line(draftKey), queuedIn: edited.changedIn })
    const waiting = yield* readOpenProject(journal)
    expect(waiting.proposals.get(draftKey)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* postProject(journal, { read: waiting.read, ...line(draftKey), move: 'accept', input: {} })
    expect(Result.isSuccess(accepted)).toBe(true)
    const applied = yield* readOpenProject(journal)
    expect(settingsVersion(applied, journalGuidance(journal).snapshot())).toMatchObject({
      number: 3, value: { _tag: 'Settings', retryLimit: 4, hostWait: 5 },
    })
    expect(settingsOf(applied, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 4, hostWait: 5 })
    expect(approvedProposals(applied, journalGuidance(journal).snapshot())).not.toBeNull()
  }))),
))

// The host sends a Settings draft back. The page must edit that draft rather than open a second
// Settings line: an open draft blocks onboarding activation, and the gear's form is the page's
// way to change its value. Editing it to a different value, reviewing and accepting it clears
// the block without a duplicate proposal.
test('the gear edits a settings draft the host sent back and activation is no longer blocked', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    // A post-activation settings change keeps the fresh review path.
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const key = ProposalKey.make('proposal:settings-draft')
    const line = { line: 'Proposal', key } as const
    const value = settingsValue(2, 5)
    const drafted = yield* cliProposal(journal, live.state, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value,
    } })
    const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
    const proposal = submitted.state.proposals.get(key)
    if (!proposal) return yield* Effect.die('missing settings proposal')
    const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
    // The host's review breaks, so the line returns to the owner as a draft with findings.
    yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { facts: evidence('Breaks', 'Settings') } },
      { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
    const blocked = yield* readOpenProject(journal)
    const draft = settingsDraft(blocked)
    expect(draft?.key).toBe(key)
    expect(draft?.proposer._tag).toBe('Human')
    expect(draft?.subject.value).toMatchObject({ _tag: 'Settings', retryLimit: 2, hostWait: 5 })
    // The open draft blocks activation until its line is accepted.
    expect(approvedProposals(blocked, journalGuidance(journal).snapshot())).toBeNull()
    // The gear's form edits the draft to a different value, not a second proposal.
    const failure = yield* Effect.promise(() => settingsSubmit(blocked, form('3', '5'), pageSubmit(journal)))
    expect(failure).toBeNull()
    const sent = yield* readOpenProject(journal)
    const settingsLines = [...sent.proposals.values()].filter(({ subject }) => subject.value._tag === 'Settings')
    expect(settingsLines.map(({ key }) => String(key))).toEqual([String(key)])
    expect(sent.proposals.get(key)?.phase._tag).toBe('Reviewing')
    expect(sent.proposals.get(key)?.subject.value).toMatchObject({ _tag: 'Settings', retryLimit: 3, hostWait: 5 })
    expect(Number(settingsOf(sent, journalGuidance(journal).snapshot()).retryLimit)).toBe(1)
    // The host passes the edited draft; the owner accepts it on the page and the line applies.
    const edited = sent.proposals.get(key)
    if (edited?.phase._tag !== 'Reviewing') return yield* Effect.die('the edited draft must be reviewing')
    const reassigned = yield* assignProposalReview(journal, edited, session, sent.read)
    yield* cliProposal(journal, reassigned.state, { ...line, move: 'review',
      input: { facts: evidence('Holds', 'Settings') } },
      { _tag: 'Review', session, ...line, queuedIn: edited.changedIn })
    const waiting = yield* readOpenProject(journal)
    expect(waiting.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    const accepted = yield* postProject(journal, { read: waiting.read, ...line, move: 'accept', input: {} })
    expect(Result.isSuccess(accepted)).toBe(true)
    const done = yield* readOpenProject(journal)
    expect(settingsVersion(done, journalGuidance(journal).snapshot())).toBeDefined()
    expect(settingsOf(done, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 3, hostWait: 5 })
    // Every proposal is accepted, so onboarding activation is no longer blocked.
    expect(approvedProposals(done, journalGuidance(journal).snapshot())).not.toBeNull()
  }))),
))

// A staff session can propose a Settings draft and then disappear. The owner cannot edit it
// (Drafting.submit requires the proposer), so the gear removes the draft with the existing
// Proposal remove. The draft clears, activation unblocks, and the owner's form is usable again.
test('the owner removes a staff-proposed settings draft and the gear form is usable again', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    // A post-activation settings change keeps the fresh review path.
    const live = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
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
    expect(approvedProposals(blocked, journalGuidance(journal).snapshot())).toBeNull()
    // A staff actor cannot remove the draft.
    const refused = yield* Effect.result(cliProposal(journal, blocked,
      { ...line, move: 'remove', input: {} }, staffAuth))
    expect(Result.isFailure(refused) && refused.failure.code).toBe('WrongActor')
    expect((yield* readOpenProject(journal)).proposals.get(key)?.phase._tag).toBe('Drafting')
    // The owner removes it from the gear.
    const failure = yield* Effect.promise(() => settingsRemove(blocked, pageSubmit(journal)))
    expect(failure).toBeNull()
    const removed = yield* readOpenProject(journal)
    expect(removed.proposals.get(key)?.phase._tag).toBe('Removed')
    expect(settingsDraft(removed)).toBeUndefined()
    expect(approvedProposals(removed, journalGuidance(journal).snapshot())).not.toBeNull()
    // The form is usable again: it opens a new Settings proposal.
    const again = yield* Effect.promise(() => settingsSubmit(removed, form('2', '5'), pageSubmit(journal)))
    expect(again).toBeNull()
    const sent = yield* readOpenProject(journal)
    const settingsLines = [...sent.proposals.values()].filter(({ subject }) => subject.value._tag === 'Settings')
    const pending = settingsLines.filter(({ phase }) => phase._tag !== 'Removed')
    expect(pending).toHaveLength(1)
    expect(pending[0]?.phase._tag).toBe('Reviewing')
    expect(pending[0]?.subject.value).toMatchObject({ _tag: 'Settings', retryLimit: 2, hostWait: 5 })
  }))),
))
