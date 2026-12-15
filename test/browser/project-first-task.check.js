import { expect } from 'bun:test'
import { chromium } from 'playwright'

export const openProjectPage = async (url) => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    await page.goto(url)
    return {
      page,
      close: () => browser.close(),
      read: (number) => page.waitForFunction((after) => Number(document.querySelector('[data-read]')?.dataset.read) >= after, number),
      readNow: () => page.evaluate(() => Number(document.querySelector('[data-read]')?.dataset.read ?? 0)),
      phase: async (name, role, phase) => {
        const card = page.getByRole('article', { name, exact: true })
        await card.locator('.state', { hasText: phase === 'ReadyToReview' ? 'Ready to review' : phase }).waitFor()
        await card.locator('.task-open .for').filter({ hasText: role }).waitFor()
      },
      accept: async (proposal) => {
        const card = page.getByRole('article').filter({ has: page.getByRole('heading', { name: proposal, exact: true }) })
        await card.getByRole('button', { name: 'Accept', exact: true }).click()
        await page.getByText('Accepted · version 1', { exact: true }).first().waitFor()
      },
      noSecret: async (secret) => {
        expect(await page.locator('body').innerText()).not.toContain(secret)
      },
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}
