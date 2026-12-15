// The walkthrough's browser surface: Playwright only, with the failure capture the walkthrough
// needs. It is deliberately separate from project-first-task.check.js: that file owns the
// performance and race coverage, and this one owns the step, screen and error accounting.
import { expect } from 'bun:test'
import { chromium } from 'playwright'

export const STEP_TIMEOUT = 5000
const READ_TIMEOUT = 5000
const CLOSE_TIMEOUT = 5000

// A step's own budget. The default keeps a page freeze quick to detect; a CLI-heavy,
// activation or reconnect step declares a longer one for its subprocesses and 10 s waits.
export const stepTimeout = (options = {}) => options.timeout ?? STEP_TIMEOUT

// The submission's deliberate stale answer is the one console error W57 may show. Chromium
// reports it as a resource load failure on the submission URL; an app console error must not
// match, even when its own words contain `409` or `Conflict`.
export const submissionConflict = (failure) => {
  if (failure.kind !== 'console' ||
      failure.detail !== 'Failed to load resource: the server responded with a status of 409 (Conflict)') return false
  if (failure.url === undefined) return false
  try {
    return new URL(failure.url).pathname === '/api/project/submissions'
  } catch {
    return false
  }
}

const format = (failure) => `${failure.kind}: ${failure.detail}`

const timed = async (run, fallback) => {
  let timer
  try {
    return await Promise.race([
      run(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), 750)
      }),
    ])
  } catch {
    return fallback
  } finally {
    clearTimeout(timer)
  }
}

const bounded = (promise, milliseconds) => {
  let timer
  return Promise.race([
    promise,
    new Promise((resolve) => {
      timer = setTimeout(resolve, milliseconds)
    }),
  ]).finally(() => clearTimeout(timer))
}

// openWalkthrough installs every listener before navigation. A per-step allow list is the only
// way an error is expected; the allow list is cleared with the step, so a declared fault cannot
// hide the next step's error.
export const openWalkthrough = async (url) => {
  const browser = await chromium.launch()
  let page
  let closeBrowserPromise
  const closeBrowser = () => {
    closeBrowserPromise ??= bounded(browser.close(), CLOSE_TIMEOUT).catch(() => {})
    return closeBrowserPromise
  }
  try {
    page = await browser.newPage()
    const visited = new Set()
    const readMarks = []
    const failures = []
    let errors = []
    let allowed = []
    let lastScreen = 'startup'
    let stepName = 'startup'
    let closed = false
    let detached = false
    let closePromise
    let navigations = 0

    const onFrameNavigated = (frame) => {
      if (frame === page.mainFrame()) navigations += 1
    }
    const add = (failure) => {
      if (closed) return
      if (allowed.some((allow) => allow(failure))) return
      errors.push(failure)
      failures.push(failure)
    }
    const onPageError = (error) => add({ kind: 'pageerror', detail: error.message })
    const onConsole = (message) => {
      if (message.type() === 'error') add({ kind: 'console', detail: message.text(), url: message.location().url })
    }
    const onRequestFailed = (request) => add({
      kind: 'requestfailed',
      detail: `${request.url()} ${request.failure()?.errorText ?? ''}`.trim(),
      url: request.url(),
    })
    const onResponse = (response) => {
      const path = new URL(response.url()).pathname
      if (path.startsWith('/api/project/') && response.status() >= 500)
        add({ kind: 'response', detail: `${response.status()} ${response.url()}`, url: response.url(), status: response.status() })
    }
    const onCrash = () => add({ kind: 'crash', detail: 'the page crashed' })

    // Detaching the event listeners before closing unsubscribes the network events whose
    // payloads carry Request/Response channels. Closing while a poll is in flight must not race
    // an event whose request has already been disposed with the page subtree.
    const detach = () => {
      closed = true
      if (detached) return
      detached = true
      for (const [event, handler] of [
        ['framenavigated', onFrameNavigated],
        ['pageerror', onPageError],
        ['console', onConsole],
        ['requestfailed', onRequestFailed],
        ['response', onResponse],
        ['crash', onCrash],
      ]) {
        try { page.off(event, handler) } catch {}
      }
    }

    page.on('framenavigated', onFrameNavigated)
    page.on('pageerror', onPageError)
    page.on('console', onConsole)
    page.on('requestfailed', onRequestFailed)
    page.on('response', onResponse)
    page.on('crash', onCrash)

    const readNow = async () => {
      const value = await page.evaluate(() => Number(document.querySelector('[data-read]')?.dataset.read ?? 0))
      readMarks.push(value)
      return value
    }
    const read = async (number) => {
      await page.waitForFunction(
        (after) => Number(document.querySelector('[data-read]')?.dataset.read ?? 0) >= after,
        number,
        { timeout: READ_TIMEOUT },
      )
      return readNow()
    }
    const visit = async (screen, locator) => {
      await locator.waitFor({ state: 'visible', timeout: READ_TIMEOUT })
      visited.add(screen)
      lastScreen = screen
      return locator
    }
    const step = async (name, run, options = {}) => {
      if (closed) throw new Error('the browser is closed')
      // An error that arrived after the previous step is this step's first failure: it must not
      // disappear when the per-step list is cleared.
      const before = errors.slice()
      stepName = name
      errors = []
      allowed = options.allow ?? []
      let timer
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), stepTimeout(options))
      })
      try {
        if (before.length) throw new Error('unexpected before this step: ' + before.map(format).join(' | '))
        await Promise.race([Promise.resolve().then(run), timeout])
        if (errors.length) throw new Error('unexpected ' + errors.map(format).join(' | '))
      } catch (error) {
        const info = {
          hash: await timed(() => page.evaluate(() => location.hash), '?'),
          read: await timed(() => page.evaluate(() => document.querySelector('[data-read]')?.dataset.read ?? 'none'), '?'),
          status: await timed(() => page.evaluate(() => document.querySelector('.page-status')?.textContent ?? ''), '?'),
        }
        const why = error instanceof Error && error.message === 'timeout' ? 'froze' : 'failed'
        const shown = [...before, ...errors]
        throw new Error(`step ${name} ${why}; url=${info.hash}; screen=${lastScreen}; read=${info.read}; status=${info.status}; errors=${
          shown.length ? shown.map(format).join(' | ') : 'none'}; ${
          error instanceof Error ? error.message : String(error)}`)
      } finally {
        clearTimeout(timer)
        allowed = []
      }
    }
    const go = async (screen, locator) => {
      await page.evaluate((next) => {
        if (location.hash !== '#' + next) location.hash = '#' + next
      }, screen)
      return locator.waitFor({ state: 'visible', timeout: READ_TIMEOUT })
    }
    const accept = async (key, version) => {
      const card = page.locator(`[id=${JSON.stringify(key)}]`)
      await card.waitFor()
      await card.getByRole('button', { name: 'Accept', exact: true }).click()
      if (version === undefined) await card.getByText(/Accepted · version \d+/u).waitFor()
      else await card.getByText(`Accepted · version ${version}`, { exact: true }).waitFor()
      return card
    }
    const noSecret = async (secret) => {
      expect(await page.locator('body').innerText()).not.toContain(secret)
    }
    const close = async () => {
      detach()
      closePromise ??= closeBrowser()
      await closePromise
    }

    try {
      await page.goto(url)
    } catch (error) {
      await close()
      throw error
    }
    return {
      page,
      browser,
      visited,
      readMarks,
      failures,
      navigations: () => navigations,
      read,
      readNow,
      visit,
      step,
      go,
      accept,
      noSecret,
      close,
      detach,
      get lastScreen() { return lastScreen },
      get stepName() { return stepName },
      assertClean: () => expect(failures.map(format)).toEqual([]),
    }
  } catch (error) {
    await closeBrowser()
    throw error
  }
}
