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
      noSecret: async (secret) => {
        expect(await page.locator('body').innerText()).not.toContain(secret)
      },
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}
