// The onboarding page groups drafting steps in tabs, keeps every tab reachable, and offers a
// single acceptance on the Activation tab. The proposals are the engine's own records.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { basename, dirname } from 'node:path'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { ProposalKey, ProposalValue } from '../core/schema/project.ts'
import { create, open, owner, startFixtureSession, withJournal } from '../src/store/project.probe.ts'
import { cliProposal, direction } from '../src/store/proposal.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const role = Schema.decodeUnknownSync(ProposalValue)({
  _tag: 'Role', name: 'Checker', icon: 'https://example.test/icons/checker.svg',
  summary: { lead: 'Checks the result against the direction.', points: ['It names every unmet check.'] },
  introduction: 'Read every result before it is accepted.', duties: ['Check the result'],
})

const waiting = (journal, project, key, value) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: ProposalKey.make(key) }
  const opened = yield* cliProposal(journal, project, { ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value } })
  // An onboarding draft waits for the owner directly; no fresh reviewer serves it.
  const submitted = yield* cliProposal(journal, opened.state, { ...line, move: 'submit', input: { value, risk: { _tag: 'None' } } })
  if (!submitted.state.proposals.has(line.key)) throw new Error('Missing proposal ' + key)
  return submitted.state
})

test('the onboarding page walks Directions, Roles, Staffing and one activation acceptance', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* startFixtureSession(journal, (yield* create(journal)).state)
    const directed = yield* waiting(journal, opened.state, 'proposal:direction', direction)
    const project = yield* waiting(journal, directed, 'proposal:checker', role)
    Bun.spawnSync(['git', 'init', '-q', dirname(dirname(path))])
    Bun.spawnSync(['git', '-C', dirname(dirname(path)), 'config', 'user.name', owner.name])
    const server = yield* Effect.promise(() => startProjectServer(dirname(dirname(path)), 'test', {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const name = basename(path)
      yield* Effect.promise(() => page.getByRole('heading', { name: 'Set up ' + name, exact: true }).waitFor())
      yield* Effect.promise(() => page.getByText(name + ' / Onboarding', { exact: true }).waitFor())

      // Every step tab is reachable from the start; there is no per-step acceptance.
      const tab = (name) => page.getByRole('tab', { name, exact: true })
      const section = (name) => page.locator(`section[aria-label="${name}"]`)
      yield* Effect.promise(() => section('Directions').waitFor())
      expect(yield* Effect.promise(() => tab('Directions').getAttribute('aria-selected'))).toBe('true')
      for (const name of ['Roles', 'Staffing', 'Activation']) {
        expect(yield* Effect.promise(() => tab(name).isDisabled())).toBe(false)
      }
      expect(yield* Effect.promise(() => section('Directions').getByRole('button', { name: 'Accept all', exact: true }).count())).toBe(0)

      // The direction card opens its modal with the standards and stages; onboarding drafts
      // have no Accept or Send back control, and revisions go through the host.
      const card = page.locator('[id="proposal:direction"]')
      yield* Effect.promise(() => card.getByText('Ready', { exact: true }).waitFor())
      yield* Effect.promise(() => card.click())
      const dialog = page.getByRole('dialog', { name: 'Direction', exact: true })
      yield* Effect.promise(() => dialog.getByRole('region', { name: 'Stages' }).waitFor())
      yield* Effect.promise(() => dialog.getByRole('region', { name: 'Relations' }).waitFor())
      yield* Effect.promise(() => dialog.getByText('Write completion', { exact: true }).waitFor())
      yield* Effect.promise(() => dialog.getByRole('region', { name: 'Standards' }).waitFor())
      expect(yield* Effect.promise(() => dialog.getByRole('button', { name: 'Accept', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => dialog.getByRole('button', { name: 'Send back', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => dialog.getByRole('textbox', { name: 'What should change?', exact: true }).count())).toBe(0)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => dialog.waitFor({ state: 'hidden' }))

      // Roles shows the role record, its subagent allowance and the new role in progress.
      yield* Effect.promise(() => tab('Roles').click())
      yield* Effect.promise(() => section('Roles').waitFor())
      yield* Effect.promise(() => section('Roles').getByText(/Model · test-model · Allowed subagents · 2/u).first().waitFor())
      yield* Effect.promise(() => section('Roles').getByText('Pipeline role', { exact: true }).waitFor())
      yield* Effect.promise(() => page.locator('[id="proposal:checker"]').getByText('Checker', { exact: true }).waitFor())
      yield* Effect.promise(() => page.locator('[id="proposal:checker"]').dispatchEvent('click'))
      const proposalModal = page.locator('.modal')
      yield* Effect.promise(() => proposalModal.getByText('Ready', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => proposalModal.getByRole('button', { name: 'Accept', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => proposalModal.getByRole('button', { name: 'Send back', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => proposalModal.getByRole('textbox', { name: 'What should change?', exact: true }).count())).toBe(0)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => proposalModal.waitFor({ state: 'hidden' }))
      yield* Effect.promise(() => section('Roles').locator('button.review-card').first().click())
      const roleModal = page.locator('.modal')
      yield* Effect.promise(() => roleModal.getByText('Review work', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => roleModal.getByRole('heading', { name: 'What should change?', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => roleModal.getByRole('button', { name: 'Revise', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => roleModal.locator('form').count())).toBe(0)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => roleModal.waitFor({ state: 'hidden' }))
      expect(yield* Effect.promise(() => section('Roles').getByRole('button', { name: 'Accept all', exact: true }).count())).toBe(0)

      // Staffing shows the folder's opening plan, already accepted from the guidance store.
      yield* Effect.promise(() => tab('Staffing').click())
      yield* Effect.promise(() => section('Staffing').waitFor())
      yield* Effect.promise(() => section('Staffing').getByRole('region', { name: 'Staffing arrangement' }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('Staffing confirmed · the staffing plan is accepted', { exact: true }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('Subagent model', { exact: true }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('Cost per one project', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => section('Staffing').getByLabel('Subagent model for Worker').inputValue())).toBe('test-model')
      expect(yield* Effect.promise(() => section('Staffing').getByRole('button', { name: 'Accept all', exact: true }).count())).toBe(0)

      // Activation shows counts and the one Accept and activate control; files and artifacts
      // are approved with it rather than reviewed per step.
      yield* Effect.promise(() => tab('Activation').click())
      const activation = page.getByRole('region', { name: 'Activation', exact: true })
      yield* Effect.promise(() => activation.getByRole('button', { name: 'Accept and activate', exact: true }).waitFor())
      expect(yield* Effect.promise(() => activation.getByRole('button', { name: 'Review activation files', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => activation.locator('[aria-label="Approved artifacts"]').count())).toBe(0)
      expect(yield* Effect.promise(() => page.locator('.board-page').count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 90_000)
