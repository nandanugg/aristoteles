// Opening a modal moves focus to its Close button, Tab and Shift+Tab stay inside the dialog,
// and closing it restores focus to the control that opened it.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { observeSession } from '../core/actions/staff-session.ts'
import { Address, StaffSessionKey, staffedIn } from '../core/schema/project.ts'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import {
  create, open, owner, session, startSession, startTestServer, withJournal,
} from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const mux = (dir, ...args) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])

const watchedKey = StaffSessionKey.make('session:' + '2'.repeat(32))

const booted = (dir) => {
  const run = watchedKey.slice('session:'.length)
  expect(mux(dir, 'new-session', '-d', '-s', 'boot-' + run, '-c', dir,
    '--', 'bash', '--noprofile', '--norc', '-i').exitCode).toBe(0)
  const pane = mux(dir, 'list-panes', '-t', '=boot-' + run, '-F', '#{pane_id}').stdout.toString().trim()
  expect(pane).toMatch(/^%\d+$/u)
  for (let index = 0; index < 100; index++) {
    if (mux(dir, 'capture-pane', '-p', '-t', pane).stdout.toString().includes('bash-')) return pane
    Bun.sleepSync(20)
  }
  throw new Error('The pane never printed its shell prompt')
}

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', owner.name]).exitCode).toBe(0)
}

const focusState = (page) => page.evaluate(() => {
  const root = document.querySelector('.modal[role="dialog"]')
  const active = document.activeElement
  const focusable = root
    ? [...root.querySelectorAll('a[href], button, input, select, textarea, [tabindex]')]
      .filter((el) => !el.matches(':disabled') && el.tabIndex >= 0 &&
        el.getAttribute('aria-hidden') !== 'true' && !el.closest('[hidden], [inert]') &&
        el.getClientRects().length > 0)
    : []
  return {
    inDialog: root !== null && active !== null && root.contains(active),
    isClose: active instanceof HTMLElement && active.getAttribute('aria-label') === 'Close',
    isFirst: focusable.length > 0 && active === focusable[0],
    isLast: focusable.length > 0 && active === focusable[focusable.length - 1],
    count: focusable.length,
  }
})

test('the modal focuses Close, traps Tab and restores focus on close', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const created = yield* create(journal)
    const active = yield* activateTasks(journal, created.state)
    const pane = booted(dir)
    const ended = yield* observeSession(journal, active, session.key, 'Ended')
    const live = (yield* startSession(journal, ended.state, {
      key: watchedKey, staff: session.staff, address: { _tag: 'Pane', id: Address.Pane.make(pane) },
      staffedIn: staffedIn(ended.state),
    })).state
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(server.url.href))
      const page = browser.page
      yield* Effect.promise(async () => {
        await browser.read(Number(live.read))
        const watch = page.getByRole('button', { name: 'Watch', exact: true })
        await watch.waitFor()
        await watch.click()
        const dialog = page.locator('.modal[role="dialog"]')
        await dialog.waitFor()
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Close')

        let state = await focusState(page)
        expect(state.isClose).toBe(true)
        expect(state.isFirst).toBe(true)
        expect(state.count).toBeGreaterThan(1)

        // Shift+Tab from the first focusable element wraps to the last inside the dialog.
        await page.keyboard.press('Shift+Tab')
        state = await focusState(page)
        expect(state.inDialog).toBe(true)
        expect(state.isLast).toBe(true)

        // Tab from the last focusable element wraps back to Close.
        await page.keyboard.press('Tab')
        state = await focusState(page)
        expect(state.inDialog).toBe(true)
        expect(state.isClose).toBe(true)

        // Several Tabs keep focus inside the dialog.
        for (let i = 0; i < state.count + 2; i++) {
          await page.keyboard.press('Tab')
          expect((await focusState(page)).inDialog).toBe(true)
        }

        // If focus leaves the dialog, a Tab brings it back to the first focusable element.
        await page.evaluate(() => {
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
        })
        await page.keyboard.press('Tab')
        state = await focusState(page)
        expect(state.inDialog).toBe(true)
        expect(state.isFirst).toBe(true)

        // Escape hides the dialog and restores focus to its opener.
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'detached' })
        expect(await watch.evaluate((el) => el === document.activeElement)).toBe(true)

        // Clicking Close also restores focus to the opener.
        await watch.click()
        await dialog.waitFor()
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Close')
        await dialog.locator('button[aria-label="Close"]').click()
        await dialog.waitFor({ state: 'detached' })
        expect(await watch.evaluate((el) => el === document.activeElement)).toBe(true)
      })
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
      mux(dir, 'kill-server')
    }
  })))), 60_000)
