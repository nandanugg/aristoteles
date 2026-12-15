// The page opened over plain http on a non-loopback address has no `crypto.randomUUID`: it
// exists only in a secure context. Every new map key must come from `crypto.getRandomValues`
// instead. This deletes randomUUID in the browser, then drives the draft forms that mint a key
// (staffing, settings), checks the onboarding role modal has no revision controls, and checks
// each submission reached the journal through the page or its HTTP route.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { chromium } from 'playwright'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { create, open, withJournal } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { startWork } from '../src/store/project-activation.probe.ts'

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('the page draws and submits without crypto.randomUUID', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const server = yield* Effect.promise(() => startProjectServer(dir, 'test', {}, 0))
    const browser = yield* Effect.promise(() => chromium.launch())
    try {
      const page = yield* Effect.promise(() => browser.newPage())
      yield* Effect.promise(() => page.addInitScript(() => {
        Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined, configurable: true })
      }))
      // Load directly on the onboarding hash: setting it after load can race the shell's
      // hashchange listener and leave the page on the phase's board screen.
      yield* Effect.promise(() => page.goto(new URL('#onboarding', server.url).href))
      yield* Effect.promise(() => page.waitForFunction(
        (read) => Number(document.querySelector('#app')?.getAttribute('data-read') ?? 0) >= read,
        Number(active.read)))
      // The page drew: no draw or connection problem, and each arrow marker has its own DOM id
      // in the staffing sketch.
      const pageStatus = yield* Effect.promise(() => page.locator('.page-status').textContent())
      expect(pageStatus).toBe('')
      // The stepwise page opens Directions first; drive its Continue buttons so Staffing is open
      // even when an accepted direction still leaves a step to pass.
      yield* Effect.promise(() => page.getByRole('tab', { name: 'Directions', exact: true }).waitFor())
      const continueTo = async (name) => {
        const button = page.getByRole('button', { name, exact: true })
        if (await button.count()) await button.dispatchEvent('click')
      }
      yield* Effect.promise(() => continueTo('Continue to roles'))
      yield* Effect.promise(() => continueTo('Continue to staffing'))
      yield* Effect.promise(() => page.getByRole('tab', { name: 'Staffing', exact: true }).dispatchEvent('click'))
      const markers = yield* Effect.promise(() => page.locator('marker').evaluateAll((nodes) => nodes.map((node) => node.id)))
      expect(markers.length).toBeGreaterThan(0)
      expect(new Set(markers).size).toBe(markers.length)

      const proposals = (project, tag) => [...project.proposals.values()]
        .filter((proposal) => proposal.subject.value._tag === tag).map((proposal) => proposal.key)
      const untilNew = (tag, before) => Effect.gen(function* () {
        const deadline = Date.now() + 10000
        while (Date.now() < deadline) {
          const project = yield* readOpenProject(journal)
          const found = proposals(project, tag).find((key) => !before.includes(key))
          if (found) return found
          yield* Effect.sleep(25)
        }
        throw new Error('Did not observe a new ' + tag + ' proposal')
      })

      // A staffing change: edit a staff card and send the arrangement as a proposal.
      const beforeStaffing = proposals(yield* readOpenProject(journal), 'Staffing')
      const staffing = page.getByRole('region', { name: 'Staffing', exact: true })
      yield* Effect.promise(() => staffing.getByRole('button', {
        name: /^Increase allowed subagents for /u }).first().dispatchEvent('click'))
      yield* Effect.promise(() => staffing.getByRole('button', { name: 'Send the staffing for review', exact: true })
        .dispatchEvent('click'))
      yield* untilNew('Staffing', beforeStaffing)

      // A role's responsibility change: onboarding revisions go through the host, so the role
      // modal has no Revise form or button. A direct API submission still reaches the journal
      // through the same owner HTTP route.
      yield* Effect.promise(() => page.getByRole('tab', { name: 'Roles', exact: true }).dispatchEvent('click'))
      const card = page.locator('section[aria-label="Roles"] button.review-card').first()
      yield* Effect.promise(() => card.dispatchEvent('click'))
      const roleModal = page.locator('.modal')
      yield* Effect.promise(() => roleModal.waitFor())
      expect(yield* Effect.promise(() => roleModal.getByRole('button', { name: 'Revise', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => roleModal.getByRole('heading', { name: 'What should change?', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => roleModal.locator('form').count())).toBe(0)
      yield* Effect.promise(() => page.keyboard.press('Escape'))
      yield* Effect.promise(() => roleModal.waitFor({ state: 'hidden' }))
      const currentProject = yield* readOpenProject(journal)
      const responsibility = {
        _tag: 'Responsibility', role: currentProject.roles.host.key,
        icon: 'https://example.test/icons/host-next.svg',
        summary: { lead: 'The role after the http add', points: ['The role owns its output.'] },
        introduction: 'The role owns its output.',
        duties: ['Own the output.'],
      }
      const responsibilityKey = 'proposal:http-responsibility'
      const post = (body) => fetch(new URL('api/project/submissions', server.url), {
        method: 'POST', headers: { origin: server.url.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const opened = yield* Effect.promise(() => post({
        read: currentProject.read, line: 'Proposal', key: responsibilityKey, move: 'open',
        input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: responsibility },
      }))
      expect(opened.status).toBe(200)
      const submitted = yield* readOpenProject(journal)
      const sent = yield* Effect.promise(() => post({
        read: submitted.read, line: 'Proposal', key: responsibilityKey, move: 'submit',
        input: { value: responsibility, risk: { _tag: 'None' } },
      }))
      expect(sent.status).toBe(200)
      const roleProposal = (yield* readOpenProject(journal)).proposals.get(responsibilityKey)
      expect(roleProposal?.subject.value).toMatchObject({
        _tag: 'Responsibility',
        icon: 'https://example.test/icons/host-next.svg',
        summary: { lead: 'The role after the http add', points: ['The role owns its output.'] },
      })

      // A settings change from the gear: edit the retry limit and send.
      const beforeSettings = proposals(yield* readOpenProject(journal), 'Settings')
      yield* Effect.promise(() => page.getByRole('button', { name: 'Settings', exact: true }).dispatchEvent('click'))
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      const settings = dialog.getByRole('region', { name: 'Project settings' })
      const retry = Number(yield* Effect.promise(() => settings.locator('input[name="retryLimit"]').inputValue()))
      yield* Effect.promise(() => settings.locator('input[name="retryLimit"]').fill(String(retry + 1)))
      yield* Effect.promise(() => settings.getByRole('button', { name: 'Apply settings', exact: true }).dispatchEvent('click'))
      yield* untilNew('Settings', beforeSettings)
    } finally {
      yield* Effect.promise(() => browser.close())
    }
  })))), 90_000)
