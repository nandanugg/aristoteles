// During onboarding the gear's Settings section shows the project's settings read-only: no
// settings form, no draft/remove controls, and no form anywhere on the onboarding page.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { settingsOf } from '../core/schema/project.ts'
import { journalGuidance } from '../core/services/project.ts'
import { create, open, startFixtureSession, startTestServer, withJournal } from '../src/store/project.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

test('the onboarding gear shows Project settings read-only without a form', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const opened = yield* create(journal)
    const live = (yield* startFixtureSession(journal, opened.state)).state
    const project = yield* readOpenProject(journal)
    expect(project.phase._tag).toBe('Onboarding')
    const settings = settingsOf(project, journalGuidance(journal).snapshot())
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(live.read)))
      yield* Effect.promise(() => page.getByRole('heading', { name: 'Set up test', exact: true }).waitFor())
      yield* Effect.promise(() => page.locator('button[aria-label="Settings"]').click())
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      yield* Effect.promise(() => dialog.waitFor())
      const section = dialog.locator('section[aria-label="Project settings"]')
      yield* Effect.promise(() => section.waitFor())
      const text = yield* Effect.promise(() => section.innerText())
      expect(text).toContain('Version')
      expect(text).toContain('Built-in defaults')
      expect(text).toContain('Retry limit')
      expect(text).toContain(String(settings.retryLimit))
      expect(text).toContain('Host wait')
      expect(text).toContain(`${settings.hostWait} minutes`)
      expect(text).toContain('read-only')
      expect(text).toContain('host')
      expect(yield* Effect.promise(() => section.locator('form, input, select, textarea, button').count())).toBe(0)
      expect(text).not.toContain('Send for review')
      expect(text).not.toContain('Apply settings')
      expect(yield* Effect.promise(() => page.locator('body form').count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 90_000)
