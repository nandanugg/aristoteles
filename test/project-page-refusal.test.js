// A proposal waiting for the owner is read-only on the page: the direction dialog shows the
// change and review facts, says to tell the host, and offers no Accept, Send back or Remove control.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { create, open, session, withJournal } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { cliProposal, direction, evidence, majorRisk } from '../src/store/proposal.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}
const active = (journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return yield* activateTasks(journal, opened.state)
})
const waitingDirection = (journal, project, key) => Effect.gen(function* () {
  const line = { line: 'Proposal', key }
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: direction } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing direction proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  return (yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Direction'), risk: majorRisk() } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })).state
})

test('a waiting direction dialog is read-only and says to tell the host', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const activeProject = yield* active(journal)
    const key = 'proposal:direction-refusal'
    const project = yield* waitingDirection(journal, activeProject, key)
    expect(project.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')

    const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#directions', server.url).href))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const directions = browser.page.locator('section[aria-label="Directions"]')
      yield* Effect.promise(() => directions.waitFor())
      const card = directions.locator('button.review-card[data-state="WaitingForOwner"]')
        .filter({ hasText: 'Write a document' }).first()
      yield* Effect.promise(() => card.dispatchEvent('click'))
      const dialog = browser.page.getByRole('dialog', { name: 'Direction', exact: true })
      yield* Effect.promise(() => dialog.getByRole('heading', { name: direction.name, exact: true }).waitFor())
      const text = yield* Effect.promise(() => dialog.innerText())
      expect(text).toContain('Tell the host what you decide.')
      expect(text).toContain('Change size · Major')
      for (const action of ['Accept', 'Remove', 'Send back'])
        expect(yield* Effect.promise(() => dialog.getByRole('button', { name: action, exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => dialog.locator('form, input, select, textarea').count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))))
