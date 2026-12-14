// The stepwise onboarding page: Directions -> Accept all -> Roles -> Accept all -> Staffing,
// with the later tabs locked and one step shown at a time. The proposals are the engine's own
// records; the page only groups them by the shared step function.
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

test('the owner walks Directions to Staffing through the locked steps', () =>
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

      // One step at a time; the later tabs are locked.
      const tab = (name) => page.getByRole('tab', { name, exact: true })
      const section = (name) => page.locator(`section[aria-label="${name}"]`)
      yield* Effect.promise(() => section('Directions').waitFor())
      expect(yield* Effect.promise(() => section('Roles').count())).toBe(0)
      expect(yield* Effect.promise(() => section('Staffing').count())).toBe(0)
      expect(yield* Effect.promise(() => tab('Directions').getAttribute('aria-selected'))).toBe('true')
      for (const name of ['Roles', 'Staffing', 'Activation'])
        expect(yield* Effect.promise(() => tab(name).isDisabled())).toBe(true)

      // The direction card opens its modal with the standards and stages; Send back is the
      // only edit there. The card chip names the review state.
      const card = page.locator('[id="proposal:direction"]')
      yield* Effect.promise(() => card.getByText('Ready', { exact: true }).waitFor())
      yield* Effect.promise(() => card.click())
      const dialog = page.getByRole('dialog', { name: 'Direction', exact: true })
      yield* Effect.promise(() => dialog.getByRole('region', { name: 'Stages' }).waitFor())
      yield* Effect.promise(() => dialog.getByRole('region', { name: 'Relations' }).waitFor())
      yield* Effect.promise(() => dialog.getByText('Write completion', { exact: true }).waitFor())
      yield* Effect.promise(() => dialog.getByRole('region', { name: 'Standards' }).waitFor())
      yield* Effect.promise(() => dialog.getByRole('textbox', { name: 'What should change?', exact: true }).waitFor())
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => dialog.waitFor({ state: 'hidden' }))

      // Accept all directions, with its confirmation, opens the Roles step.
      yield* Effect.promise(() => section('Directions').getByRole('button', { name: 'Accept all', exact: true }).click())
      const confirm = page.getByRole('dialog', { name: 'Accept all directions', exact: true })
      yield* Effect.promise(() => confirm.getByRole('button', { name: 'Accept all', exact: true }).click())
      yield* Effect.promise(() => confirm.waitFor({ state: 'hidden' }))
      yield* Effect.promise(() => section('Roles').waitFor())
      expect(yield* Effect.promise(() => section('Directions').count())).toBe(0)
      expect(yield* Effect.promise(() => tab('Staffing').isDisabled())).toBe(true)

      // The role cards keep the role record, its subagent allowance and the new role in progress.
      yield* Effect.promise(() => section('Roles').getByText(/Model · test-model · Allowed subagents · 2/u).first().waitFor())
      yield* Effect.promise(() => section('Roles').getByText('Pipeline role', { exact: true }).waitFor())
      yield* Effect.promise(() => page.locator('[id="proposal:checker"]').getByText('Checker', { exact: true }).waitFor())
      // The onboarding modal card uses the old mapped chip too.
      yield* Effect.promise(() => page.locator('[id="proposal:checker"]').dispatchEvent('click'))
      const proposalModal = page.locator('.modal')
      yield* Effect.promise(() => proposalModal.getByText('Ready', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => proposalModal.getByText('Waiting for you', { exact: true }).count())).toBe(0)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => proposalModal.waitFor({ state: 'hidden' }))
      yield* Effect.promise(() => section('Roles').locator('button.review-card').first().click())
      const roleModal = page.locator('.modal')
      yield* Effect.promise(() => roleModal.getByText('Review work', { exact: true }).waitFor())
      yield* Effect.promise(() => roleModal.getByRole('heading', { name: 'What should change?', exact: true }).waitFor())
      yield* Effect.promise(() => roleModal.getByRole('button', { name: 'Revise', exact: true }).waitFor())
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => roleModal.waitFor({ state: 'hidden' }))

      yield* Effect.promise(() => section('Roles').getByRole('button', { name: 'Accept all', exact: true }).click())
      const rolesConfirm = page.getByRole('dialog', { name: 'Accept all roles', exact: true })
      yield* Effect.promise(() => rolesConfirm.getByRole('button', { name: 'Accept all', exact: true }).click())
      yield* Effect.promise(() => rolesConfirm.waitFor({ state: 'hidden' }))

      // Staffing opens after the roles settle; its plan and editor are reachable.
      yield* Effect.promise(() => section('Staffing').waitFor())
      expect(yield* Effect.promise(() => section('Roles').count())).toBe(0)
      yield* Effect.promise(() => section('Staffing').getByText('Host’s proposed arrangement', { exact: true }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByRole('region', { name: 'Staffing arrangement' }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('The host proposes the staffing.', { exact: true }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('Subagent model', { exact: true }).waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('test-model', { exact: true }).first().waitFor())
      yield* Effect.promise(() => section('Staffing').getByText('host, pipeline', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => section('Staffing').getByRole('button', { name: 'Send the staffing for review', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => tab('Activation').isDisabled())).toBe(true)
      expect(yield* Effect.promise(() => page.locator('.board-page').count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 90_000)
