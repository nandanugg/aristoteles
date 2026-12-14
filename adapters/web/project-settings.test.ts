import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import {
  ProposalKey, ReadPosition, Refusal, settingsOf, settingsVersion, type Submission,
} from '../../core/schema/project.ts'
import { journalGuidance, type Journal } from '../../core/services/project.ts'
import { create, open, session, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, settingsValue } from '../../src/store/proposal.probe.ts'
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

test('the gear change applies at once and shows the new version', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const before = yield* journal.eventsAfter(ReadPosition.make(0))
    const submissions: Submission[] = []
    const submit = (input: Submission) => {
      submissions.push(input)
      return pageSubmit(journal)(input)
    }
    const failure = yield* Effect.promise(() => settingsSubmit(active.state, form('2', '5'), submit))
    expect(failure).toBeNull()
    const added = (yield* journal.eventsAfter(ReadPosition.make(before.at(-1)?.number ?? 0)))
      .map(({ line, move }) => [line, move])
    expect(added).toEqual([
      ['Proposal', 'open'], ['Proposal', 'accept'], ['Project', 'apply'],
    ])
    expect(submissions.map(({ line, move }) => [line, move])).toEqual([['Proposal', 'open']])
    const applied = yield* readOpenProject(journal)
    expect(settingsVersion(applied, journalGuidance(journal).snapshot())).toMatchObject({
      number: 1, value: { _tag: 'Settings', retryLimit: 2, hostWait: 5 },
    })
    expect(settingsOf(applied, journalGuidance(journal).snapshot())).toMatchObject({ retryLimit: 2, hostWait: 5 })
    expect([...applied.proposals.values()].filter(({ subject }) => subject.value._tag === 'Settings')
      .map(({ phase }) => phase._tag)).toEqual(['Accepted'])
  }))),
))

test('an unchanged settings value is refused with the exact reason', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
    const failure = yield* Effect.promise(() => settingsSubmit(active.state, form('1', '10'), pageSubmit(journal)))
    expect(failure).not.toBeNull()
    expect(String(failure?.why)).toBe('Change at least one setting.')
    const unchanged = yield* readOpenProject(journal)
    expect(settingsVersion(unchanged, journalGuidance(journal).snapshot())).toBeUndefined()
    expect([...unchanged.proposals.values()].filter(({ subject }) => subject.value._tag === 'Settings')).toEqual([])
  }))),
))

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

test('the onboarding gear edits its Settings draft and removes a staff draft', () => withJournal((path) =>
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
    // The onboarding gear still opens and submits a Settings proposal for review by the owner.
    const again = yield* Effect.promise(() => settingsSubmit(removed, form('2', '5'), pageSubmit(journal)))
    expect(again).toBeNull()
    const proposed = yield* readOpenProject(journal)
    const settingsLines = [...proposed.proposals.values()].filter(({ subject }) => subject.value._tag === 'Settings')
    const pending = settingsLines.filter(({ phase }) => phase._tag !== 'Removed')
    expect(pending).toHaveLength(1)
    expect(pending[0]?.phase._tag).toBe('WaitingForOwner')
    expect(pending[0]?.subject.value).toMatchObject({ _tag: 'Settings', retryLimit: 2, hostWait: 5 })
  }))),
))
