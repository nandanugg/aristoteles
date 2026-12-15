// The direction dialog's own refusal surface: a stale owner action must leave its refusal in
// the dialog, not only on the page-level banner or by closing the dialog.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { Rationale } from '../core/schema/project.ts'
import { create, open, session, withJournal } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'
import { cliProposal, direction, evidence } from '../src/store/proposal.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const until = async (read, description) => {
  const deadline = Date.now() + 10000
  do {
    const value = await read()
    if (value) return value
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error('Did not observe ' + description)
}
const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}
const active = (journal) => Effect.gen(function* () {
  const opened = yield* create(journal)
  return (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
})
const waitingDirection = (journal, project, key) => Effect.gen(function* () {
  const line = { line: 'Proposal', key }
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: direction } })
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value: direction, risk: { _tag: 'None' } } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) throw new Error('Missing direction proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  return (yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
    input: { facts: evidence('Holds', 'Direction') } },
  { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })).state
})

test('a stale direction action keeps its refusal in the dialog', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const activeProject = yield* active(journal)
    const key = 'proposal:direction-refusal'
    const project = yield* waitingDirection(journal, activeProject, key)
    expect(project.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
    expect(project.read).toBeGreaterThan(activeProject.read)

    const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
    let browser
    let release
    try {
      // The waiting direction's dialog lives on the post-activation Directions screen; the
      // onboarding page is view-only and opens no direction dialog.
      browser = yield* Effect.promise(() => openProjectPage(new URL('#directions', server.url).href))
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const directions = browser.page.locator('section[aria-label="Directions"]')
      yield* Effect.promise(() => directions.waitFor())
      const card = directions.locator('button.review-card[data-state="WaitingForOwner"]')
        .filter({ hasText: 'Write a document' }).first()
      // The page polls while the dialog is open; a DOM click avoids Playwright's actionability
      // retry against a node the poll re-renders, while still running the real handler.
      yield* Effect.promise(() => card.dispatchEvent('click'))
      const dialog = browser.page.getByRole('dialog', { name: 'Direction', exact: true })
      yield* Effect.promise(() => dialog.getByRole('heading', { name: direction.name, exact: true }).waitFor())

      let held
      const released = new Promise((resolve) => { release = resolve })
      const continueRoute = async (route) => {
        try { await route.continue() } catch { /* the page or the unroute already handled it */ }
      }
      yield* Effect.promise(() => browser.page.route(/\/api\/project\/events\?/u, async (route) => {
        if (held !== undefined) return continueRoute(route)
        held = route
        await released
        return continueRoute(route)
      }))
      yield* Effect.promise(() => until(() => held !== undefined, 'held page poll'))

      // The proposal changes after the dialog drew it: its owner send-back raises changedIn.
      const sentBack = yield* cliProposal(journal, project, { line: 'Proposal', key, move: 'sendBack',
        input: { why: Rationale.make('The direction needs a narrower example.') } })
      expect(sentBack.state.proposals.get(key)?.phase._tag).toBe('Drafting')

      yield* Effect.promise(() => dialog.getByRole('button', { name: 'Accept', exact: true }).dispatchEvent('click'))
      const alert = dialog.getByRole('alert')
      yield* Effect.promise(() => alert.waitFor({ timeout: 5000 }))
      expect(yield* Effect.promise(() => alert.innerText()))
        .toContain('The proposal or its basis has changed.')
    } finally {
      release?.()
      if (browser) {
        yield* Effect.promise(() => browser.page.unroute(/\/api\/project\/events\?/u).catch(() => {}))
        yield* Effect.promise(() => browser.close())
      }
      server.stop()
    }
  })))))
