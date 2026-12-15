import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { ProposalKey } from '../../core/schema/project.ts'
import { create, open, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, direction } from '../../src/store/proposal.probe.ts'
import { staffAuthorityOf } from '../../src/store/question.probe.ts'
import { launchNextReview } from './proposal.ts'

test('launchNextReview returns null and starts no fresh child when only an onboarding proposal is waiting for the owner', () => withJournal((path) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const live = yield* startFixtureSession(journal, opened.state)
    const line = { line: 'Proposal', key: ProposalKey.make('proposal:onboarding-only') } as const
    const openedProposal = yield* cliProposal(journal, live.state, {
      ...line, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction },
    }, staffAuthorityOf())
    yield* cliProposal(journal, openedProposal.state,
      { ...line, move: 'submit', input: { value: direction } }, staffAuthorityOf())
    let openedChildren = 0
    const result = yield* launchNextReview(dirname(dirname(path)), journal, {
      reconcile: () => Effect.void,
      open: () => Effect.sync(() => { openedChildren += 1 }),
    })
    expect(result).toBeNull()
    expect(openedChildren).toBe(0)
  }))),
), 30_000)
