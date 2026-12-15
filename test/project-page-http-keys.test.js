// The page opened over plain http on a non-loopback address has no `crypto.randomUUID`: it
// exists only in a secure context. Every new map key must come from `crypto.getRandomValues`
// instead. This deletes randomUUID in the browser, draws the view-only onboarding page, checks
// the Started gear's read-only Project settings, and checks a host-side proposal reached the
// journal through the owner HTTP route.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { chromium } from 'playwright'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { settingsOf, settingsVersion } from '../core/schema/project.ts'
import { journalGuidance } from '../core/services/project.ts'
import { create, open, withJournal } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('the page draws read-only settings and accepts owner submissions without crypto.randomUUID', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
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
      // The page drew: no draw or connection problem. The view-only onboarding opens on its
      // first step and the direction sequence draws each arrow marker with its own DOM id.
      const pageStatus = yield* Effect.promise(() => page.locator('.page-status').textContent())
      expect(pageStatus).toBe('')
      yield* Effect.promise(() => page.getByRole('heading', { name: '1. Directions', exact: true }).waitFor())
      yield* Effect.promise(() => page.getByRole('heading', { name: 'Onboarding', exact: true }).waitFor())
      yield* Effect.promise(() => page.locator('header.lean .crumb').waitFor())
      expect(yield* Effect.promise(() => page.locator('.stepper button').count())).toBe(5)
      expect(yield* Effect.promise(() => page.getByRole('tab').count())).toBe(0)
      const markers = yield* Effect.promise(() => page.locator('marker').evaluateAll((nodes) => nodes.map((node) => node.id)))
      expect(markers.length).toBeGreaterThan(0)
      expect(new Set(markers).size).toBe(markers.length)

      // A role's responsibility change is host work: the page has no role editor. A direct API
      // submission still reaches the journal through the same owner HTTP route.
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
        input: { value: responsibility },
      }))
      expect(sent.status).toBe(200)
      const roleProposal = (yield* readOpenProject(journal)).proposals.get(responsibilityKey)
      expect(roleProposal?.subject.value).toMatchObject({
        _tag: 'Responsibility',
        icon: 'https://example.test/icons/host-next.svg',
        summary: { lead: 'The role after the http add', points: ['The role owns its output.'] },
      })

      // The legacy gear's Project settings are read-only: values stay visible, no form controls.
      yield* Effect.promise(() => page.evaluate(() => { location.hash = '#waits' }))
      const settingsButton = page.getByRole('button', { name: 'Settings', exact: true })
      yield* Effect.promise(() => settingsButton.waitFor())
      yield* Effect.promise(() => settingsButton.click())
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      yield* Effect.promise(() => dialog.waitFor())
      const settings = dialog.getByRole('region', { name: 'Project settings' })
      yield* Effect.promise(() => settings.waitFor())
      const current = yield* readOpenProject(journal)
      const guidance = journalGuidance(journal).snapshot()
      const values = settingsOf(current, guidance)
      const accepted = settingsVersion(current, guidance)
      const settingsText = yield* Effect.promise(() => settings.innerText())
      expect(settingsText).toContain('Version')
      expect(settingsText).toContain(accepted
        ? `v${accepted.number} · accepted in ${accepted.acceptedIn}`
        : 'Built-in defaults')
      expect(settingsText).toContain('Retry limit')
      expect(settingsText).toContain(String(values.retryLimit))
      expect(settingsText).toContain('Host wait')
      expect(settingsText).toContain(`${values.hostWait} minutes`)
      expect(settingsText).toContain('read-only')
      expect(settingsText).not.toContain('Apply settings')
      expect(yield* Effect.promise(() => settings.locator('form, input, select, textarea, button').count())).toBe(0)
    } finally {
      yield* Effect.promise(() => browser.close())
    }
  })))), 90_000)
