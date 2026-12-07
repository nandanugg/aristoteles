// The page opened over plain http on a non-loopback address has no `crypto.randomUUID`: it
// exists only in a secure context. Every new map key must come from `crypto.getRandomValues`
// instead. This deletes randomUUID in the browser, then drives the three draft forms that mint
// a key (staffing, a responsibility, settings) and checks each submission reached the journal.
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
    const dir = dirname(path)
    gitOwner(dir)
    const opened = yield* create(journal)
    const active = (yield* startWork(journal, yield* activateTasks(journal, opened.state))).state
    const server = yield* Effect.promise(() => startProjectServer(dir, { ARISTOTELES_DB: path }, 0))
    const browser = yield* Effect.promise(() => chromium.launch())
    try {
      const page = yield* Effect.promise(() => browser.newPage())
      yield* Effect.promise(() => page.addInitScript(() => {
        Object.defineProperty(Crypto.prototype, 'randomUUID', { value: undefined, configurable: true })
      }))
      yield* Effect.promise(() => page.goto(server.url.href))
      yield* Effect.promise(() => page.evaluate(() => { location.hash = '#onboarding' }))
      yield* Effect.promise(() => page.waitForFunction(
        (read) => Number(document.querySelector('#app')?.getAttribute('data-read') ?? 0) >= read,
        Number(active.read)))
      // The page drew: no draw or connection problem, and each arrow marker has its own DOM id.
      const pageStatus = yield* Effect.promise(() => page.locator('.page-status').textContent())
      expect(pageStatus).toBe('')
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

      // A role's responsibility change: open the card, edit, send.
      const beforeRole = proposals(yield* readOpenProject(journal), 'Responsibility')
      const card = page.locator('section[aria-label="Project roles"] details.role-directory-card').first()
      yield* Effect.promise(() => card.locator('summary').click())
      yield* Effect.promise(() => card.locator('input[name="summary"]').fill('The role after the http add'))
      yield* Effect.promise(() => card.getByRole('button', { name: 'Send for review', exact: true }).click())
      yield* untilNew('Responsibility', beforeRole)

      // A staffing change: edit the accepted plan and send it.
      const beforeStaffing = proposals(yield* readOpenProject(journal), 'Staffing')
      const staffing = page.getByRole('region', { name: 'Staffing' })
      yield* Effect.promise(() => staffing.getByRole('button', { name: 'Edit the staffing', exact: true }).click())
      const editor = page.getByRole('form', { name: 'Edit the staffing arrangement' })
      yield* Effect.promise(() => editor.waitFor())
      yield* Effect.promise(() => editor.locator('article[aria-label^="Staff "] input[name$="~subagents"]').first().fill('1'))
      yield* Effect.promise(() => editor.getByRole('button', { name: 'Send the staffing for review', exact: true }).click())
      yield* untilNew('Staffing', beforeStaffing)

      // A settings change from the gear: edit the retry limit and send.
      const beforeSettings = proposals(yield* readOpenProject(journal), 'Settings')
      yield* Effect.promise(() => page.getByRole('button', { name: 'Settings', exact: true }).click())
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      const settings = dialog.getByRole('region', { name: 'Project settings' })
      const retry = Number(yield* Effect.promise(() => settings.locator('input[name="retryLimit"]').inputValue()))
      yield* Effect.promise(() => settings.locator('input[name="retryLimit"]').fill(String(retry + 1)))
      yield* Effect.promise(() => settings.getByRole('button', { name: 'Send for review', exact: true }).click())
      yield* untilNew('Settings', beforeSettings)
    } finally {
      yield* Effect.promise(() => browser.close())
    }
  })))), 90_000)
