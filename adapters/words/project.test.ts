import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import {
  Proposal, ProposalKey, Rationale, RelayedAct, TokenCount, TaskKey, Staff,
} from '../../core/schema/project.ts'
import { journalGuidance } from '../../core/services/project.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { create, open, session, staff, startFixtureSession, withJournal } from '../../src/store/project.probe.ts'
import {
  actMoveWords, finishedTaskLineWords, finishedTimeWords, pipelineCardLabelWords, pipelineDiffFieldWords,
  pipelineDiffLabels, pipelineDiffMarkedWords, pipelineHeaderWords, pipelineRiskWords,
  pipelineStageWords, pipelineStandardFieldLabelWords, proposalStateWords, projectIntroductionWords,
  relayedActWords, sidebarAlertEventWords, sidebarHeadingWords, sidebarThemeOptions,
  staffInstructionLabel, staffInstructionWords, tellHostWords, withStaffBrief,
} from './project.ts'
import { direction } from '../../src/store/proposal.probe.ts'

const reviewing = (retryCount: number) => Schema.decodeUnknownSync(Proposal)({
  key: 'proposal:review', subject: { _tag: 'Onboarding', value: direction },
  questions: [], basis: { _tag: 'None' }, proposer: { _tag: 'Human' }, retryCount,
  returnedAfterMajor: { _tag: 'None' },
  phase: { _tag: 'Reviewing', assignment: { _tag: 'Waiting', queuedIn: 1 } }, changedIn: 2,
})

test('a first review is Assessing; a review after a send-back is Revising', () => {
  expect(proposalStateWords(reviewing(0))).toBe('Assessing')
  expect(proposalStateWords(reviewing(1))).toBe('Revising')
})

test('tell-the-host wording covers every page variant and optional decision list', () => {
  expect(tellHostWords('decide')).toBe('Tell the host what you decide.')
  expect(tellHostWords('decide', [])).toBe('Tell the host what you decide.')
  expect(tellHostWords('decide', ['a', 'b'])).toBe('Tell the host what you decide: a, b.')
  expect(tellHostWords('raise')).toBe('Tell the host what you decide about this raise.')
  expect(tellHostWords('raise', [])).toBe('Tell the host what you decide about this raise.')
  expect(tellHostWords('raise', ['drop the task']))
    .toBe('Tell the host what you decide about this raise: drop the task.')
  expect(tellHostWords('change')).toBe('Tell the host what to change.')
  expect(tellHostWords('changeAnything')).toBe('To change anything, tell the host.')
  expect(tellHostWords('answer')).toBe('To answer, tell the host.')
  expect(tellHostWords('settleDrop')).toBe('Tell the host what you found to settle the drop.')
})

const introduction = (member: Staff) => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const opened = yield* create(journal, [], member)
  yield* startFixtureSession(journal, opened.state, session)
  const project = yield* readOpenProject(journal)
  const live = project.sessions.get(session.key)
  if (live?._tag !== 'Live') throw new Error('Expected a live session')
  return String(projectIntroductionWords(project, journalGuidance(journal).snapshot(), live, project.read))
}))))

test('the custom instruction wording is one label with Present text or None', () => {
  const text = 'Keep each answer under 200 lines.'
  const present = Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'Present', text } })
  const none = Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'None' } })
  expect(staffInstructionLabel).toBe('Custom instruction')
  expect(staffInstructionWords(present)).toBe(text)
  expect(staffInstructionWords(none)).toBe('None')
  expect(withStaffBrief('Prompt', present)).toBe(`Prompt\n\nCustom instruction: ${text}`)
  expect(withStaffBrief('Prompt', none)).toBe('Prompt')
})

test('a Present staff brief prints its custom instruction in the session introduction', async () => {
  const text = 'Keep each answer under 200 lines.'
  const member = Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'Present', text } })
  const intro = await introduction(member)
  expect(intro).toContain(`Custom instruction: ${text}`)
})

test('a None staff brief prints no custom instruction and adds no blank line', async () => {
  const text = 'Keep each answer under 200 lines.'
  const present = await introduction(Schema.decodeUnknownSync(Staff)({
    ...staff, brief: { _tag: 'Present', text },
  }))
  const none = await introduction(Schema.decodeUnknownSync(Staff)({
    ...staff, brief: { _tag: 'None' },
  }))
  expect(none).not.toContain('Custom instruction')
  expect(present.split('\n').filter((line) => line !== `Custom instruction: ${text}`).join('\n')).toBe(none)
})

test('relayed act words name every new move and state the applied event without a risk line', async () => {
  const project = await withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    return (yield* create(journal)).state
  }))))
  const proposal = ProposalKey.make('proposal:example')
  expect(actMoveWords({ _tag: 'Start' })).toBe('Accept and activate the onboarding drafts')
  expect(actMoveWords({ _tag: 'Remove', proposal, why: Rationale.make('It is not needed.') }))
    .toBe('Remove proposal proposal:example: It is not needed.')
  expect(actMoveWords({
    _tag: 'AddBudget', task: TaskKey.make('task:example'),
    value: { tokens: { _tag: 'Limited', max: TokenCount.make(50) }, minutes: { _tag: 'Unlimited' } },
  })).toBe('Add budget to task task:example')
  const act = Schema.decodeUnknownSync(RelayedAct)({
    key: 'act:example', move: { _tag: 'Start' }, words: 'The owner started the project.',
    relayedBy: 'session:' + '1'.repeat(32), askedIn: 2,
    phase: { _tag: 'Applied', in: 4 }, changedIn: 2,
  })
  const words = relayedActWords(project, act)
  expect(words).toContain('Relayed act act:example · Applied')
  expect(words).toContain('Move: Accept and activate the onboarding drafts')
  expect(words).toContain('Applied in event 4')
  expect(words).not.toContain('Risk')
  expect(words).not.toContain('Asked')
})

test('pipeline words cover stage labels, header plurals, cards, risk and diff lines', () => {
  expect(pipelineStageWords('Drafting')).toBe('Drafting')
  expect(pipelineStageWords('Reviewing')).toBe('Reviewing')
  expect(pipelineStageWords('WaitingForOwner')).toBe('Waits for you')
  expect(String(pipelineHeaderWords(0, 0))).toBe('Pipeline · 0 changes')
  expect(String(pipelineHeaderWords(1, 0))).toBe('Pipeline · 1 change')
  expect(String(pipelineHeaderWords(1, 1))).toBe('Pipeline · 1 change · 1 wait for you')
  expect(String(pipelineHeaderWords(3, 2))).toBe('Pipeline · 3 changes · 2 waits for you')
  expect(pipelineCardLabelWords('Direction', 'Delivery', 'Lead', 'Major — Reason.'))
    .toBe('Direction · Delivery · by Lead · Major — Reason.')
  expect(pipelineRiskWords({ _tag: 'Minor' })).toBe('Minor')
  expect(pipelineRiskWords({ _tag: 'Major', why: Rationale.make('Reason.') })).toBe('Major — Reason.')
  expect(pipelineStandardFieldLabelWords('Evidence', 'summary')).toBe('Standard Evidence summary')
  expect(String(pipelineDiffFieldWords(pipelineDiffLabels.source, 'Local'))).toBe('Source: Local')
  expect(pipelineDiffMarkedWords('remove', 'Old line')).toBe('− Old line')
})

test('sidebar words cover headings, theme labels, alert event words and finished lines', () => {
  expect(sidebarHeadingWords).toBe('Finished tasks and display')
  expect(sidebarThemeOptions.map(({ value, label }) => [value, label])).toEqual([
    ['system', 'System'], ['light', 'Light'], ['dark', 'Dark'],
  ])
  expect(sidebarAlertEventWords).toEqual({
    you: 'Something waits for you',
    down: 'A staff member stops answering',
    raise: 'A task is raised',
    ticket: 'A ticket is finished',
  })
  expect(finishedTaskLineWords('Delivery', 0)).toBe(`Delivery · ${finishedTimeWords(0)}`)
})
