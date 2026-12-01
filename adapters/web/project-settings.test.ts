import { expect, test } from 'bun:test'
import { Effect, Result } from 'effect'
import { Authority } from '../../core/actions/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { ProposalKey, settingsOf, type Submission } from '../../core/schema/project.ts'
import { create, open, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { settingsValue } from '../../src/store/proposal.probe.ts'
import { ownerAuthority } from '../../src/store/question.probe.ts'
import { projectSubmission } from './project.ts'
import { settingsProposal } from './app/project-gear.ts'

const form = (retryLimit: string, hostWait: string) => {
  const fields = new FormData()
  fields.set('retryLimit', retryLimit)
  fields.set('hostWait', hostWait)
  return fields
}

test('the gear decodes the two settings inputs as a checked Settings value', () => {
  expect(Result.getOrThrow(settingsProposal(form('2', '5')))).toEqual(settingsValue(2, 5))
  expect(Result.isFailure(settingsProposal(form('', '5')))).toBe(true)
  expect(Result.isFailure(settingsProposal(form('-1', '5')))).toBe(true)
  expect(Result.isFailure(settingsProposal(form('many', '5')))).toBe(true)
})

test('the page opens, submits and accepts a settings proposal through the checked handler', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const post = (input: Submission) => projectSubmission(journal, new Request('http://localhost/project/submissions', {
      method: 'POST', body: JSON.stringify(input),
    })).pipe(Effect.provideService(Authority, { actor: Effect.succeed(ownerAuthority) }))
    const key = ProposalKey.make('proposal:settings')
    const value = settingsValue(2, 5)
    const openInput = { _tag: 'Onboarding' as const }
    const draft = yield* post({ read: live.state.read, line: 'Proposal', key, move: 'open',
      input: { subject: openInput, previous: { _tag: 'None' }, value } })
    expect(draft.status).toBe(200)
    const drafted = yield* readOpenProject(journal)
    const submitted = yield* post({ read: drafted.read, line: 'Proposal', key, move: 'submit', input: { value } })
    expect(submitted.status).toBe(200)
    const reviewed = yield* readOpenProject(journal)
    expect(reviewed.proposals.get(key)?.value).toMatchObject({ _tag: 'Settings', retryLimit: 2, hostWait: 5 })
    // A submitted proposal still changes nothing until the owner accepts it.
    expect(reviewed.settings._tag).toBe('None')
    expect(Number(settingsOf(reviewed).retryLimit)).toBe(1)
  }))),
))
