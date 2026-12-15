// The board's fix card and modal: one Major header, the fix's difference from the guidance the
// project has now, the reviewer's facts, and no owner controls (the page tells the host). The
// card names the task and keeps its key out of the visible text.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { open, session, staffInput, withJournal, startTestServer } from '../src/store/project.probe.ts'
import { cliProposal, evidence, majorRisk, settingsValue } from '../src/store/proposal.probe.ts'
import { commandOutcomes, promptDirection, reportReview, resultInput, taskKey, taskLine, toWorking } from '../src/store/task.probe.ts'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { startChild } from '../core/actions/staff-session.ts'
import { Direction, ProposalKey, Rationale, type Project } from '../core/schema/project.ts'
import type { Journal } from '../core/services/project.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const proposalLine = { line: 'Proposal', key: ProposalKey.make('proposal:fix') } as const
const byPipeline = { _tag: 'Staff', session } as const
const existingRule = promptDirection.standards[0]!.rules[0]!
const fixDirection = Direction.make({
  ...promptDirection,
  standards: promptDirection.standards.map((standard) => ({ ...standard,
    rules: [{ ...existingRule, brief: 'Use a clear, short result.' }] })),
})

const raiseAfterReview = (journal: Journal, project: Project) => Effect.gen(function* () {
  const task = project.tasks.get(taskKey)
  if (task?.phase._tag !== 'Working') throw new Error('Expected an active attempt')
  const reported = yield* staffInput(journal, resultInput(project.read, 7, task.phase.attempt.number))
  const { state: queued } = yield* commandOutcomes(journal, reported.state.read)
  const { state: assigned } = yield* startChild(journal, queued, taskKey, session, 'Review')
  return (yield* reportReview(journal, assigned, 'Breaks')).state
})

test('the board fix card and modal say Major once and show the diff and facts with no owner controls', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const { state: working } = yield* toWorking(journal, promptDirection, settingsValue(0))
    const raised = yield* Effect.result(raiseAfterReview(journal, working))
    if (raised._tag === 'Failure') throw new Error('raise: ' + raised.failure.code + ' ' + raised.failure.why)
    let state = raised.success
    const assessed = yield* Effect.result(staffInput(journal, {
      ...taskLine, move: 'assess', read: state.read,
      input: { missed: 'Guidance', why: 'The rule needs one scoped addition.' },
    }))
    if (assessed._tag === 'Failure') throw new Error('assess: ' + assessed.failure.code + ' ' + assessed.failure.why)
    state = assessed.success.state
    state = (yield* cliProposal(journal, state, {
      ...proposalLine, move: 'submit',
      input: {
        subject: { _tag: 'Fix', task: taskKey },
        value: fixDirection,
      },
    }, byPipeline)).state
    const draft = state.proposals.get(proposalLine.key)
    const live = state.sessions.get(session.key)
    if (!draft || live?._tag !== 'Live') throw new Error('Missing fix review duty')
    const assigned = yield* assignProposalReview(journal, draft, live, state.read)
    state = (yield* cliProposal(journal, assigned.state, {
      ...proposalLine, move: 'review',
      input: { facts: evidence('Holds', 'Direction'), risk: majorRisk('It rewrites the rule.') },
    }, { _tag: 'Review', session: live, ...proposalLine, queuedIn: draft.changedIn })).state
    expect(state.proposals.get(proposalLine.key)?.phase._tag).toBe('WaitingForOwner')

    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      yield* Effect.promise(() => browser.read(Number(state.read)))
      yield* Effect.promise(() => browser.page.evaluate(() => { location.hash = '#board' }))
      const turn = browser.page.locator('section[aria-label="Your turn"]')
      const header = 'Guidance fix · Major — It rewrites the rule.'
      yield* Effect.promise(() => turn.getByText(header, { exact: true }).waitFor())
      expect(yield* Effect.promise(() => turn.getByText('1 of 1 waiting', { exact: true }).count())).toBe(0)
      const cardText = yield* Effect.promise(() => turn.innerText())
      expect(cardText.match(/Guidance fix · Major/gu)?.length).toBe(1)
      expect(cardText).toContain('Tell the host what you decide.')
      expect(cardText).toContain('First work')
      expect(cardText).not.toContain('task:sample')
      expect(cardText).not.toContain('proposal:fix')

      yield* Effect.promise(() => turn.getByRole('button', { name: 'Review the fix', exact: true }).click())
      const dialog = browser.page.getByRole('dialog', { name: 'Guidance fix' })
      yield* Effect.promise(() => dialog.waitFor())
      const modalText = yield* Effect.promise(() => dialog.innerText())
      expect(modalText.match(/Guidance fix · Major/gu)?.length).toBe(1)
      expect(modalText).toContain(header)
      expect(modalText).toContain('Changed rules')
      expect(modalText).toContain('Readable result')
      expect(modalText).toContain('was: "Use clear wording."')
      expect(modalText).toContain('now: "Use a clear, short result."')
      expect(modalText).toContain('No rule is removed.')
      expect(modalText).toContain('1 other rule unchanged.')
      expect(modalText).not.toContain('unchanged criteria keep')
      expect(modalText).toContain('Review facts')
      expect(modalText).toContain('D1 Grounded · Holds')
      expect(modalText).toContain('F1 Change size')
      expect(modalText).toContain('Tell the host what you decide.')
      expect(modalText).not.toContain('task:sample')
      expect(modalText).not.toContain('proposal:fix')
      for (const action of ['Accept', 'Remove', 'Send back'])
        expect(yield* Effect.promise(() => dialog.getByRole('button', { name: action, exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => dialog.locator('form, input, textarea').count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))
