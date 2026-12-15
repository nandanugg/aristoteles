// End-to-end smoke for the started work page: the live canvas loads with real work and its
// task view opens. Detailed canvas, modal, placement and interaction claims live beside their
// components and derived code in unit tests.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { TaskKey } from '../core/schema/project.ts'
import { startTestServer } from '../src/store/project.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'
import {
  deliveryDirection, open, openStarted, sendWorkingTask, withJournal,
} from './work-page-canvas.check.js'

test('the started work page shows the live canvas with its task view', async () => {
  await withJournal(async (path) => {
    const fixture = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const dir = dirname(dirname(path))
      Bun.spawnSync(['git', 'init', '-q', dir])
      Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner'])
      const started = yield* openStarted(journal, deliveryDirection())
      const state = yield* sendWorkingTask(
        journal, started.state, started.live, TaskKey.make('task:smoke'), 'Smoke task',
      )
      return { read: Number(state.read) }
    })))
    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      browser = await openProjectPage(server.url.href)
      const page = browser.page
      await browser.read(fixture.read)
      await page.locator('.wk svg.cv').waitFor()
      const card = page.locator('svg.cv g.tcard[data-task-key="task:smoke"]')
      await card.waitFor()
      await card.click()
      const dialog = page.locator('.modal[role="dialog"]')
      await dialog.waitFor()
      expect(await dialog.getAttribute('aria-label')).toBe('Smoke task')
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  })
}, 30_000)
