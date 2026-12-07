import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { Proposal } from '../../core/schema/project.ts'
import { proposalStateWords } from './project.ts'
import { direction } from '../../src/store/proposal.probe.ts'

const reviewing = (retryCount: number) => Schema.decodeUnknownSync(Proposal)({
  key: 'proposal:review', subject: { _tag: 'Onboarding', value: direction },
  questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount,
  phase: { _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: 1 } }, changedIn: 2,
})

test('a first review is Assessing; a review after a send-back is Revising', () => {
  expect(proposalStateWords(reviewing(0))).toBe('Assessing')
  expect(proposalStateWords(reviewing(1))).toBe('Revising')
})
