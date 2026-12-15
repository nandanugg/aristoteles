// The new page screens run end to end in a real browser: the work page loads real work and
// the folder projects page loads its cards. Detailed P-item claims live in unit tests beside
// their components.
import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { dirname, join } from 'node:path'
import { basename } from 'node:path'
import { chromium } from 'playwright'
import { Authority } from '../core/actions/project.ts'
import { observeSession } from '../core/actions/staff-session.ts'
import { Name, TaskKey } from '../core/schema/project.ts'
import {
  create, open, session, startFixtureSession, startTestServer, withJournal,
} from '../src/store/project.probe.ts'
import { activateTasks, draftFor, promptDirection } from '../src/store/task.probe.ts'
import { sendTask } from '../core/actions/task.ts'

const hostAuthority = Effect.provideService(Authority, {
  actor: Effect.succeed({ _tag: 'Host', session }),
})

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const openStarted = (journal, taskName) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = opened.state
  if (project.phase._tag === 'Onboarding') {
    project = yield* activateTasks(journal, project, promptDirection)
  } else {
    project = (yield* startFixtureSession(journal, project, session)).state
  }
  if (taskName !== undefined) {
    const key = TaskKey.make('task:smoke')
    const { key: _key, ...draft } = draftFor(project, key)
    project = (yield* sendTask(journal, key, project.read, {
      ...draft, name: Name.make(taskName),
    }).pipe(hostAuthority)).state
  }
  project = (yield* observeSession(journal, project, session.key, 'Ended')).state
  return project
})

const runEffect = (area, effect) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(area)
  return yield* effect(journal)
})))

const withBrowser = async (url, run) => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(url)
    await run(page)
    expect(errors).toEqual([])
  } finally {
    await browser.close()
  }
}

test('the work page loads real project work in the browser', () =>
  withJournal(async (path) => {
    gitOwner(dirname(dirname(path)))
    const state = await runEffect(path, (journal) => openStarted(journal, 'Smoke work'))
    const server = await startTestServer(path, {}, 0)
    try {
      await withBrowser(server.url.href, async (page) => {
        await page.waitForFunction((read) =>
          Number(document.querySelector('[data-read]')?.dataset.read ?? 0) >= read, Number(state.read))
        await page.locator('.wp-shell .wk').waitFor()
        await page.locator('svg.cv g.node').first().waitFor()
        const card = page.locator('svg.cv g.tcard, svg.cv g.tstack').first()
        await card.waitFor()
        await page.locator('section.panel[aria-label="Staff"] .sr2').first().waitFor()
        await page.locator('section.panel[aria-label="Pipeline"] .pipet').waitFor()
        expect(await page.locator('.page-status').textContent()).toBe('')
        await card.click()
        const dialog = page.locator('.modal[role="dialog"]')
        await dialog.waitFor()
        expect((await dialog.getAttribute('aria-label'))?.length).toBeGreaterThan(0)
      })
    } finally {
      server.stop()
    }
  }, 30_000))

test('the projects page loads in the browser', () =>
  withJournal(async (path) => {
    const workspace = dirname(dirname(path))
    const folder = basename(workspace)
    gitOwner(workspace)
    const busyArea = join(workspace, '.work', 'busy')
    const emptyArea = join(workspace, '.work', 'empty')
    await runEffect(busyArea, (journal) => openStarted(journal, 'Smoke work'))
    await runEffect(emptyArea, (journal) => openStarted(journal))
    const server = await startTestServer(busyArea, {}, 0)
    try {
      await withBrowser(new URL('/projects', server.url).href, async (page) => {
        await page.getByRole('heading', { name: `Projects in ${folder}`, exact: true }).waitFor()
        await page.locator('ul.pgrid a.pcard').first().waitFor()
        expect(await page.locator('ul.pgrid a.pcard').count()).toBe(2)
      })
    } finally {
      server.stop()
    }
  }, 30_000))
