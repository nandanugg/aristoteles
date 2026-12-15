import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { chromium } from 'playwright'
import { OpeningRole } from '../../core/schema/project.ts'
import { create, open, withJournal, startTestServer } from '../../src/store/project.probe.ts'

const role = (key: string, name: string, icon: string) => Schema.decodeUnknownSync(OpeningRole)({
  key, name, icon,
  responsibility: {
    number: 1, acceptedIn: 1, value: {
      summary: { lead: 'Does the work.', points: ['The work is checked.'] },
      introduction: 'Read the brief.', duties: ['Do the work.'],
    },
  },
})

test('a role icon falls back to the initial mark on a broken URL and recovers on the same card', () =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const icons = Bun.serve({
      hostname: '127.0.0.1', port: 0,
      fetch: () => new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24"/></svg>',
        { headers: { 'content-type': 'image/svg+xml' } }),
    })
    const server = await startTestServer(path, {}, 0)
    const browser = await chromium.launch()
    try {
      const goodIcon = `http://127.0.0.1:${icons.port}/good.svg`
      await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
        const journal = yield* open(path)
        yield* create(journal, [
          role('role:good', 'Good', goodIcon),
          role('role:broken', 'Broken', 'http://127.0.0.1:1/missing.svg'),
        ])
      })))
      const page = await browser.newPage()
      await page.goto(new URL('#waits', server.url).href)
      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const roles = page.getByRole('dialog', { name: 'Settings', exact: true })
        .locator('section[aria-label="Roles"]')
      const good = roles.locator('.gear-item').filter({ hasText: 'Good' })
      const broken = roles.locator('.gear-item').filter({ hasText: 'Broken' })
      await good.locator('img.role-icon').waitFor()
      await page.waitForFunction((src) => {
        const image = document.querySelector(`img.role-icon[src="${src}"]`)
        return image instanceof HTMLImageElement && image.complete && image.naturalWidth > 0
      }, goodIcon)
      await page.waitForFunction(() => {
        const item = [...document.querySelectorAll('section[aria-label="Roles"] .gear-item')]
          .find((node) => node.textContent?.includes('Broken'))
        const image = item?.querySelector('img.role-icon')
        const mark = item?.querySelector('.role-mark')
        return image instanceof HTMLElement && mark instanceof HTMLElement &&
          image.style.display === 'none' && mark.style.display === 'inline-flex'
      })
      expect(await broken.locator('.role-mark').textContent()).toBe('B')
      // Fixing the URL on the same card lets onLoad restore the image and hide the mark.
      await page.evaluate((src) => {
        const item = [...document.querySelectorAll('section[aria-label="Roles"] .gear-item')]
          .find((node) => node.textContent?.includes('Broken'))
        const image = item?.querySelector('img.role-icon')
        if (image instanceof HTMLImageElement) image.src = src
      }, goodIcon)
      await page.waitForFunction((src) => {
        const item = [...document.querySelectorAll('section[aria-label="Roles"] .gear-item')]
          .find((node) => node.textContent?.includes('Broken'))
        const image = item?.querySelector('img.role-icon')
        const mark = item?.querySelector('.role-mark')
        return image instanceof HTMLImageElement && image.getAttribute('src') === src &&
          image.complete && image.naturalWidth > 0 && image.style.display !== 'none' &&
          mark instanceof HTMLElement && mark.style.display === 'none'
      }, goodIcon)
    } finally {
      await browser.close()
      server.stop()
      icons.stop(true)
    }
  }), 30_000)
