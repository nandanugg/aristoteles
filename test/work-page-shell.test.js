// The new work page shell end to end in a real browser: the lean top bar, the folder projects
// page, the left sidebar with finished tasks and display preferences, the lost-connection
// banner, onboarding activation and a new empty project.
import { expect, test } from 'bun:test'
import { Effect } from 'effect'
import { basename, dirname, join } from 'node:path'
import { chromium } from 'playwright'
import { Authority } from '../core/actions/project.ts'
import { observeSession, startChild } from '../core/actions/staff-session.ts'
import { recordTaskCommands, sendTask } from '../core/actions/task.ts'
import {
  Markdown, Name, ProposalKey, QuestionKey, ReadPosition, TaskKey,
} from '../core/schema/project.ts'
import {
  create, open, session, staffInput, startFixtureSession, startTestServer, withJournal,
} from '../src/store/project.probe.ts'
import { cliProposal } from '../src/store/proposal.probe.ts'
import {
  activateTasks, draftFor, promptDirection, reportReview, reviewAs,
} from '../src/store/task.probe.ts'

const hostAuthority = Effect.provideService(Authority, {
  actor: Effect.succeed({ _tag: 'Host', session }),
})

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

const sendNamed = (journal, project, key, name) => Effect.gen(function* () {
  const { key: _key, ...draft } = draftFor(project, key)
  const sent = yield* sendTask(journal, key, project.read, { ...draft, name: Name.make(name) }).pipe(hostAuthority)
  return sent.state
})

const askOwner = (journal, project, key, text) => staffInput(journal, {
  read: project.read, line: 'Question', owner: { _tag: 'Project' },
  key: QuestionKey.make(key), move: 'open',
  input: { to: { _tag: 'Human' }, text: Markdown.make(text), expects: { _tag: 'ShortAnswer' } },
}).pipe(Effect.map(({ state }) => state))

const completeTask = (journal, project, key, name) => Effect.gen(function* () {
  const { key: _key, ...draft } = draftFor(project, key)
  const sent = yield* sendTask(journal, key, project.read, { ...draft, name: Name.make(name) }).pipe(hostAuthority)
  const begun = yield* staffInput(journal, {
    read: sent.state.read, line: 'Task', key, move: 'next', input: {},
  }, session)
  const reported = yield* staffInput(journal, {
    read: begun.state.read, line: 'Task', key, move: 'next',
    input: {
      attempt: 1, answer: 'Result',
      files: [{ path: 'output', image: { _tag: 'Present', contents: '7' }, changed: [{ first: 1, last: 1 }] }],
    },
  }, session)
  const ready = yield* recordTaskCommands(journal, key, reported.state.read, [])
  const assigned = yield* startChild(journal, ready.state, key, session, 'Review')
  const done = yield* reportReview(journal, assigned.state, 'Holds',
    { line: 'Task', key }, reviewAs(assigned.state, { line: 'Task', key }))
  return done.state
})

// A started project on the default probe workflow, optionally with open tasks, open owner
// questions and finished tasks. The host session is ended unless asked to stay live, so the
// server's watcher never appends session observations while the browser test runs.
const openStarted = (journal, options = {}) => Effect.gen(function* () {
  const opened = yield* create(journal)
  let project = opened.state
  if (project.phase._tag === 'Onboarding') {
    project = yield* activateTasks(journal, opened.state, promptDirection)
    for (const { key, name } of options.tasks ?? [])
      project = yield* sendNamed(journal, project, TaskKey.make(key), name)
    for (const [index, text] of (options.questions ?? []).entries())
      project = yield* askOwner(journal, project, `question:owner-${index + 1}`, text)
    for (const { key, name } of options.finished ?? [])
      project = yield* completeTask(journal, project, TaskKey.make(key), name)
    if (options.endSession !== false)
      project = (yield* observeSession(journal, project, session.key, 'Ended')).state
  }
  return project
})

const openShell = async (url, options = {}) => {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({
      colorScheme: options.colorScheme ?? 'light',
      reducedMotion: 'reduce',
      viewport: { width: 1280, height: 720 },
    })
    const page = await context.newPage()
    await page.goto(url)
    return {
      page,
      close: () => browser.close(),
      read: (number) => page.waitForFunction((after) =>
        Number(document.querySelector('[data-read]')?.dataset.read ?? 0) >= after, number),
    }
  } catch (error) {
    await browser.close()
    throw error
  }
}

const runEffect = (area, effect) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(area)
  return yield* effect(journal)
})))

const waitingProposal = (journal, project, key, value) => Effect.gen(function* () {
  const line = { line: 'Proposal', key: ProposalKey.make(key) }
  const opened = yield* cliProposal(journal, project, {
    ...line, move: 'open',
    input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
  })
  const submitted = yield* cliProposal(journal, opened.state, {
    ...line, move: 'submit', input: { value },
  })
  if (!submitted.state.proposals.has(line.key)) throw new Error('Missing proposal ' + key)
  return submitted.state
})

test('the started top bar shows the folder crumb, project name and ticket chips and the crumb opens the projects page', () =>
  withJournal(async (path) => {
    const folder = basename(dirname(dirname(path)))
    gitOwner(dirname(dirname(path)))
    const state = await runEffect(path, (journal) => openStarted(journal, {
      tasks: [
        { key: 'task:alpha', name: 'Draft the report' },
        { key: 'task:beta', name: 'Check the numbers' },
      ],
    }))
    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      browser = await openShell(server.url.href)
      const { page } = browser
      await browser.read(Number(state.read))

      const header = page.locator('header.lean.wp-topbar')
      await header.waitFor()
      expect(await page.locator('.panel-btn').getAttribute('aria-label'))
        .toBe('Show the sidebar: finished tasks and display')
      expect(await page.locator('.panel-btn').getAttribute('aria-expanded')).toBe('false')
      expect(await page.locator('.panel-btn').getAttribute('aria-controls')).toBe('prefs')

      const crumb = page.locator('header .crumb')
      expect(await crumb.getAttribute('aria-label')).toBe(`Browse the projects in ${folder}`)
      expect((await crumb.innerText()).trim()).toBe(folder)
      expect(await crumb.evaluate((node) => node.tagName)).toBe('BUTTON')
      expect(await page.locator('header .sep').innerText()).toBe('/')
      expect(await page.locator('header h1').innerText()).toBe('test')

      const noLegacy = await page.locator('body').innerText()
      expect(noLegacy).not.toContain('View only')
      expect(noLegacy).not.toContain('Set up test')
      expect(await page.getByRole('heading', { name: /^Set up /u }).count()).toBe(0)
      expect(await page.locator('.onboarding-host-note').count()).toBe(0)
      expect(await page.locator('.board-page').count()).toBe(0)

      const tickets = page.getByRole('group', { name: 'Show one ticket', exact: true })
      await tickets.waitFor()
      const chips = tickets.getByRole('button')
      expect(await chips.allInnerTexts()).toEqual(['All tickets', 'Draft the report', 'Check the numbers'])
      expect(await chips.nth(0).getAttribute('aria-pressed')).toBe('true')
      expect(await chips.nth(1).getAttribute('aria-pressed')).toBe('false')
      expect(await chips.nth(2).getAttribute('aria-pressed')).toBe('false')
      expect(await tickets.locator('i[aria-hidden="true"]').count()).toBe(2)

      await crumb.click()
      await page.waitForFunction(() => location.pathname === '/projects')
      await page.getByRole('heading', { name: `Projects in ${folder}`, exact: true }).waitFor()
      expect(await crumb.getAttribute('aria-current')).toBe('page')
      expect(await page.locator('header h1').count()).toBe(0)
      expect(await page.locator('.tickets').count()).toBe(0)
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))

test('the projects page lists real ticket names, owner waits and open links for every project card', () =>
  withJournal(async (path) => {
    const workspace = dirname(dirname(path))
    const folder = basename(workspace)
    gitOwner(workspace)
    const busyArea = join(workspace, '.work', 'busy')
    const emptyArea = join(workspace, '.work', 'empty')
    const busyState = await runEffect(busyArea, (journal) => openStarted(journal, {
      tasks: [
        { key: 'task:one', name: 'Draft the plan' },
        { key: 'task:two', name: 'Check the numbers' },
        { key: 'task:three', name: 'Publish the report' },
        { key: 'task:four', name: 'Archive the notes' },
      ],
      questions: ['Which draft first?', 'Which tone?', 'Who signs?'],
    }))
    const emptyState = await runEffect(emptyArea, (journal) => openStarted(journal, {}))
    expect(emptyState.phase._tag).toBe('Started')

    const server = await startTestServer(busyArea, {}, 0)
    let browser
    try {
      const route = await fetch(new URL('/projects', server.url))
      expect(route.status).toBe(200)
      expect(route.headers.get('content-type') ?? '').toContain('text/html')
      const html = await route.text()
      expect(html).toContain('<div id="app"></div>')
      expect(html).toContain('/app.js')

      browser = await openShell(server.url.href)
      const { page } = browser
      await browser.read(Number(busyState.read))
      await page.locator('header .crumb').click()
      await page.waitForFunction(() => location.pathname === '/projects')
      await page.getByRole('heading', { name: `Projects in ${folder}`, exact: true }).waitFor()
      await page.waitForFunction(() => document.querySelectorAll('ul.pgrid a.pcard').length === 2)

      const busyCard = page.locator('a.pcard[href="/open?project=busy"]')
      const emptyCard = page.locator('a.pcard[href="/open?project=empty"]')
      expect(await busyCard.getAttribute('aria-current')).toBe('page')
      expect(await busyCard.getAttribute('class')).toBe('pcard here')
      expect(await busyCard.getAttribute('aria-label')).toBe('Current project busy')
      expect(await emptyCard.getAttribute('aria-current')).toBeNull()
      expect(await emptyCard.getAttribute('class')).toBe('pcard')
      expect(await emptyCard.getAttribute('aria-label')).toBe('Open project empty')
      expect(await busyCard.locator('b').innerText()).toBe('busy')
      expect(await emptyCard.locator('b').innerText()).toBe('empty')

      const busyText = await busyCard.innerText()
      expect(busyText).toContain('Draft the plan, Check the numbers, and 2 more')
      expect(busyText).not.toContain('Publish the report')
      expect(busyText).not.toContain('Archive the notes')
      expect(await busyCard.locator('em').allInnerTexts()).toEqual([
        'question · Which draft first? (short answer)',
        'question · Which tone? (short answer)',
        'and 1 more',
      ])
      expect(busyText).not.toContain('Who signs?')

      const emptyText = await emptyCard.innerText()
      expect(emptyText).toContain('Nothing in progress')
      expect(emptyText).toContain('Nothing needs you')
      expect(await emptyCard.locator('span.ok').innerText()).toBe('Nothing needs you')
      expect(await emptyCard.locator('em').count()).toBe(0)
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))

test('the left sidebar opens finished tasks newest first and closes by backdrop or Escape', () =>
  withJournal(async (path) => {
    gitOwner(dirname(dirname(path)))
    const finished = Array.from({ length: 12 }, (_, index) => {
      const n = String(index + 1).padStart(2, '0')
      return { key: `task:finished-${n}`, name: `Finished task ${n}` }
    })
    const { state, doneAt } = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const project = yield* openStarted(journal, { finished })
      const events = yield* journal.eventsAfter(ReadPosition.make(0))
      const times = new Map()
      for (const { key } of finished) {
        const taskEvents = events.filter((event) => event.line === 'Task' && event.key === key)
        const last = taskEvents.at(-1)
        if (!last) throw new Error('Missing finished event for ' + key)
        times.set(key, last.at.epochMilliseconds)
      }
      return { state: project, doneAt: times }
    })))

    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      browser = await openShell(server.url.href)
      const { page } = browser
      await browser.read(Number(state.read))
      const panel = page.locator('.panel-btn')
      const prefs = page.locator('aside.prefs#prefs')
      expect(await prefs.count()).toBe(0)

      await panel.click()
      await prefs.waitFor()
      expect(await panel.getAttribute('aria-expanded')).toBe('true')
      expect(await panel.getAttribute('aria-label')).toBe('Hide the sidebar: finished tasks and display')
      expect(await prefs.getAttribute('aria-label')).toBe('Finished tasks and display')
      const scrim = page.locator('.scrim')
      await scrim.waitFor()
      expect(await scrim.count()).toBe(1)
      const box = await prefs.boundingBox()
      expect(Math.round(box.x)).toBe(0)

      expect(await prefs.locator('h3').allInnerTexts()).toEqual(['Finished tasks', 'Display'])
      const prefsText = await prefs.innerText()
      for (const label of [
        'Theme', 'System', 'Light', 'Dark', 'Animation', 'Sound on alerts',
        'Something waits for you', 'A staff member stops answering', 'A task is raised',
        'A ticket is finished', 'Play the alert sound',
      ]) expect(prefsText).toContain(label)
      expect(prefsText).not.toContain('Projects in ')
      expect(prefsText).not.toContain('Nothing in progress')

      const rows = prefs.locator('ol.dlist button.dt')
      expect(await rows.count()).toBe(10)
      const expectedTitles = finished.slice(2).reverse().map(({ name }) => name)
      expect(await rows.locator('span').allInnerTexts()).toEqual(expectedTitles)
      expect(await prefs.locator('ol.dlist > li.prn').innerText()).toBe('Older work: ask the host')
      expect(prefsText).not.toContain('Finished task 02')
      expect(prefsText).not.toContain('Finished task 01')

      const dots = await rows.locator('i').evaluateAll((nodes) =>
        nodes.map((node) => getComputedStyle(node).backgroundColor))
      expect(dots).toHaveLength(10)
      for (const colour of dots) expect(colour).not.toBe('rgba(0, 0, 0, 0)')
      const smallTexts = await rows.locator('small').allInnerTexts()
      expectedTitles.forEach((title, index) => {
        expect(smallTexts[index].startsWith(`${title} · `)).toBe(true)
        expect(smallTexts[index].slice(title.length + 3).length).toBeGreaterThan(0)
      })
      const firstAt = doneAt.get(finished.at(-1).key)
      const expectedFirstSmall = await page.evaluate(({ title, at }) =>
        `${title} · ${new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))}`,
      { title: 'Finished task 12', at: firstAt })
      expect(smallTexts[0]).toBe(expectedFirstSmall)

      await rows.first().click()
      const dialog = page.getByRole('dialog', { name: 'Finished task 12', exact: true })
      await dialog.waitFor()
      expect(await page.locator('aside.prefs').count()).toBe(0)
      expect(await page.locator('.scrim').count()).toBe(0)
      expect(await dialog.locator('.task-view-state').innerText()).toBe('Done')
      expect(await dialog.getByText('Summary', { exact: true }).count()).toBe(1)

      // The dimmed backdrop behind a modal closes it.
      await page.locator('.modal-back').click({ position: { x: 4, y: 4 } })
      await dialog.waitFor({ state: 'hidden' })

      await panel.click()
      await prefs.waitFor()
      await page.keyboard.press('Escape')
      await prefs.waitFor({ state: 'hidden' })
      expect(await page.locator('.scrim').count()).toBe(0)
      expect(await panel.getAttribute('aria-expanded')).toBe('false')

      await panel.click()
      await prefs.waitFor()
      await page.locator('.scrim').click({ position: { x: 1000, y: 300 } })
      await prefs.waitFor({ state: 'hidden' })
      expect(await panel.getAttribute('aria-expanded')).toBe('false')
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))

test('display preferences are browser-only and persist theme, animation, sound and alert toggles', () =>
  withJournal(async (path) => {
    gitOwner(dirname(dirname(path)))
    const state = await runEffect(path, (journal) => openStarted(journal, {}))
    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      const chime = await fetch(new URL('/chime.wav', server.url))
      expect(chime.status).toBe(200)
      expect(chime.headers.get('content-type')).toBe('audio/wav')
      const bytes = new Uint8Array(await chime.arrayBuffer())
      expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF')
      expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE')

      browser = await openShell(server.url.href, { colorScheme: 'light' })
      const { page } = browser
      await browser.read(Number(state.read))
      const requests = []
      page.on('request', (request) => requests.push({ method: request.method(), path: new URL(request.url()).pathname }))
      await page.evaluate(() => {
        window.__chimes = []
        HTMLMediaElement.prototype.play = function () {
          window.__chimes.push(new URL(this.src).pathname)
          return Promise.resolve()
        }
      })
      const snapshotBefore = await (await fetch(new URL('/api/project/snapshot', server.url))).json()
      const eventsBefore = await (await fetch(new URL('/api/project/events?after=0', server.url))).json()

      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('light')
      await page.locator('.panel-btn').click()
      const prefs = page.locator('aside.prefs#prefs')
      await prefs.waitFor()

      // Defaults: System theme, animation on, sound off, every alert event on and disabled.
      expect(await prefs.locator('input[name="theme"]').count()).toBe(3)
      expect(await prefs.locator('input[name="theme"][value="system"]').isChecked()).toBe(true)
      expect(await prefs.locator('input[name="theme"][value="light"]').isChecked()).toBe(false)
      expect(await prefs.locator('input[name="theme"][value="dark"]').isChecked()).toBe(false)
      const animation = prefs.getByRole('switch', { name: 'Animation', exact: true })
      const sound = prefs.getByRole('switch', { name: 'Sound on alerts', exact: true })
      expect(await animation.isChecked()).toBe(true)
      expect(await sound.isChecked()).toBe(false)
      expect(await prefs.getByText('How this page looks and sounds in this browser only.', { exact: true }).count()).toBe(1)
      const events = prefs.locator('.evs input[data-ev]')
      expect(await events.count()).toBe(4)
      expect(await events.evaluateAll((nodes) => nodes.map((node) => node.dataset.ev)))
        .toEqual(['you', 'down', 'raise', 'ticket'])
      expect(await events.evaluateAll((nodes) => nodes.map((node) => node.checked))).toEqual([true, true, true, true])
      expect(await events.evaluateAll((nodes) => nodes.map((node) => node.disabled))).toEqual([true, true, true, true])
      expect(await prefs.locator('.evs').evaluate((node) => node.disabled)).toBe(true)

      // Theme choice applies to the root element and persists.
      await prefs.locator('.seg3 label', { hasText: 'Dark' }).click()
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark')
      expect(await page.evaluate(() => localStorage.getItem('aristoteles.theme'))).toBe('dark')
      expect(await prefs.locator('input[name="theme"][value="dark"]').isChecked()).toBe(true)
      await prefs.locator('.seg3 label', { hasText: 'Light' }).click()
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
      expect(await page.evaluate(() => localStorage.getItem('aristoteles.theme'))).toBe('light')
      await prefs.locator('.seg3 label', { hasText: 'System' }).click()
      expect(await page.evaluate(() => localStorage.getItem('aristoteles.theme'))).toBe('system')
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')

      // Animation off adds the calm class and persists; turning it back on removes it.
      await animation.click()
      await page.waitForFunction(() => document.documentElement.classList.contains('calm'))
      expect(await animation.isChecked()).toBe(false)
      expect(await page.evaluate(() => localStorage.getItem('aristoteles.animation'))).toBe('off')
      await animation.click()
      await page.waitForFunction(() => !document.documentElement.classList.contains('calm'))
      expect(await animation.isChecked()).toBe(true)
      expect(await page.evaluate(() => localStorage.getItem('aristoteles.animation'))).toBe('on')

      // Sound on enables the four event toggles, persists and rings the chime.
      await sound.click()
      await page.waitForFunction(() => localStorage.getItem('aristoteles.sound') === 'on')
      expect(await sound.isChecked()).toBe(true)
      expect(await events.evaluateAll((nodes) => nodes.map((node) => node.disabled))).toEqual([false, false, false, false])
      expect(await prefs.locator('.evs').evaluate((node) => node.disabled)).toBe(false)
      expect(await page.evaluate(() => window.__chimes)).toEqual(['/chime.wav'])

      // One event toggle persists in the alerts record while the others stay on.
      const raise = prefs.locator('.evs input[data-ev="raise"]')
      await raise.click()
      expect(await raise.isChecked()).toBe(false)
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('aristoteles.alerts')))).toEqual({
        you: 'on', down: 'on', raise: 'off', ticket: 'on',
      })
      expect(await prefs.locator('.evs input[data-ev="you"]').isChecked()).toBe(true)
      expect(await prefs.locator('.evs input[data-ev="down"]').isChecked()).toBe(true)
      expect(await prefs.locator('.evs input[data-ev="ticket"]').isChecked()).toBe(true)

      // The test button plays the vendored chime file.
      await page.evaluate(() => { window.__chimes = [] })
      await prefs.getByRole('button', { name: 'Play the alert sound', exact: true }).click()
      expect(await page.evaluate(() => window.__chimes)).toEqual(['/chime.wav'])

      // Nothing in display preferences changes the project or submits anything.
      const snapshotAfter = await (await fetch(new URL('/api/project/snapshot', server.url))).json()
      const eventsAfter = await (await fetch(new URL('/api/project/events?after=0', server.url))).json()
      expect(snapshotAfter.project.read).toBe(snapshotBefore.project.read)
      expect(eventsAfter).toEqual(eventsBefore)
      expect(requests.filter(({ path }) => path === '/api/project/submissions')).toEqual([])
      expect(await page.locator('form').count()).toBe(0)
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))

test('a failed events poll shows the stale banner and stale drawing until the next successful poll', () =>
  withJournal(async (path) => {
    gitOwner(dirname(dirname(path)))
    const state = await runEffect(path, (journal) => openStarted(journal, {
      tasks: [{ key: 'task:alpha', name: 'Live ticket' }],
    }))
    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      browser = await openShell(server.url.href)
      const { page } = browser
      await browser.read(Number(state.read))
      await page.locator('svg.cv').waitFor()
      expect(await page.locator('.conn-banner').count()).toBe(0)
      expect(await page.locator('.wp-shell').getAttribute('data-stale')).toBeNull()
      expect(await page.locator('.wk').getAttribute('data-stale')).toBeNull()
      await page.evaluate(() => { window.__kept = 'kept' })

      const eventsRoute = /\/api\/project\/events(?:\?|$)/u
      await page.route(eventsRoute, (route) => route.abort())
      const banner = page.locator('.conn-banner')
      await banner.waitFor({ timeout: 5000 })
      expect(await banner.getAttribute('role')).toBe('status')
      expect((await banner.innerText()).trim()).toMatch(/^Not updating since \d{2}:\d{2}:\d{2} · retrying$/u)
      expect(await page.locator('.wp-shell').getAttribute('class')).toContain('stale')
      expect(await page.locator('.wp-shell').getAttribute('data-stale')).toBe('true')
      expect(await page.locator('.wk').getAttribute('class')).toContain('stale')
      expect(await page.locator('.wk').getAttribute('data-stale')).toBe('true')
      const filter = await page.locator('.wk .wrap').evaluate((node) => getComputedStyle(node).filter)
      expect(filter).toContain('grayscale')
      // The stale drawing keeps the last read project instead of going blank.
      expect(await page.locator('.wk svg.cv g.node').count()).toBeGreaterThan(0)

      await page.unroute(eventsRoute)
      await banner.waitFor({ state: 'hidden', timeout: 5000 })
      await page.waitForFunction(() =>
        !document.querySelector('.wp-shell')?.classList.contains('stale') &&
        document.querySelector('.wp-shell')?.getAttribute('data-stale') === null &&
        !document.querySelector('.wk')?.classList.contains('stale') &&
        document.querySelector('.wk')?.getAttribute('data-stale') === null)
      expect(await page.locator('.conn-banner').count()).toBe(0)
      expect(await page.locator('.wk .wrap').evaluate((node) => getComputedStyle(node).filter)).toBe('none')
      expect(await page.evaluate(() => window.__kept)).toBe('kept')
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))

test('the onboarding page shows a lean folder / Onboarding top bar and activates into the work page', () =>
  withJournal(async (path) => {
    const workspace = dirname(dirname(path))
    const folder = basename(workspace)
    gitOwner(workspace)
    await Bun.write(join(workspace, 'AGENTS.md'), 'Read the approved project instructions.\n')
    const state = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal)
      const live = yield* startFixtureSession(journal, created.state, session)
      return yield* waitingProposal(journal, live.state, 'proposal:direction', promptDirection)
    })))

    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      browser = await openShell(server.url.href)
      const { page } = browser
      await browser.read(Number(state.read))

      const header = page.locator('header.lean.wp-topbar')
      await header.waitFor()
      expect((await page.locator('header .crumb').innerText()).trim()).toBe(folder)
      expect(await page.locator('header .sep').innerText()).toBe('/')
      expect(await page.locator('header h1').innerText()).toBe('Onboarding')
      expect(await page.locator('.tickets').count()).toBe(0)
      const text = await page.locator('body').innerText()
      expect(text).not.toContain('View only')
      expect(text).not.toContain(`Set up ${folder}`)
      expect(text).not.toContain('Set up test')
      expect(await page.getByRole('heading', { name: /^Set up /u }).count()).toBe(0)
      expect(await page.locator('.onboarding-host-note').count()).toBe(0)
      expect(await page.locator('nav.sidebar').count()).toBe(0)

      const stepper = page.locator('ol.stepper')
      await stepper.waitFor()
      expect(await stepper.locator('li').count()).toBe(5)
      for (const [name] of [['Draft roles'], ['Draft staff'], ['Draft the workflow'], ['Review everything']]) {
        await page.getByRole('button', { name, exact: true }).click()
      }
      const accept = page.getByRole('button', { name: 'Accept and activate', exact: true })
      await accept.waitFor()
      expect(await accept.isDisabled()).toBe(false)
      await accept.click()

      // Activation moves the shell to the new work page, not the legacy board page.
      await page.locator('.wk').waitFor({ timeout: 10000 })
      expect(await page.locator('.board-page').count()).toBe(0)
      expect(await page.locator('nav.sidebar').count()).toBe(0)
      expect(await page.locator('header h1').innerText()).toBe('test')
      expect(await page.locator('.wk > div > .panel').count()).toBe(2)
      expect(await page.locator('.wk > aside.side').count()).toBe(1)
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))

test('a new project with no tasks shows every role idle without a prompt and keeps the staff panel', () =>
  withJournal(async (path) => {
    gitOwner(dirname(dirname(path)))
    const state = await runEffect(path, (journal) => openStarted(journal, {}))
    const server = await startTestServer(path, {}, 0)
    let browser
    try {
      browser = await openShell(server.url.href)
      const { page } = browser
      await browser.read(Number(state.read))
      await page.locator('.wk').waitFor()
      expect(await page.locator('.board-page').count()).toBe(0)
      expect(await page.locator('nav.sidebar').count()).toBe(0)

      // P1 layout: no section titles or task board, the work grid with the scrolling staff side.
      expect(await page.locator('.wk h1, .wk h2, .wk h3').count()).toBe(0)
      expect(await page.getByRole('heading', { name: /Board|Staff|Directions|Waits for you|Activity|Stats/u }).count()).toBe(0)
      expect(await page.locator('article.card.task, .task-open').count()).toBe(0)
      const layout = await page.locator('.wk').evaluate((node) => {
        const style = getComputedStyle(node)
        const side = node.querySelector(':scope > aside.side')
        return {
          display: style.display,
          columns: style.gridTemplateColumns,
          sideOverflow: side ? getComputedStyle(side).overflowY : null,
          sideRight: side ? side.getBoundingClientRect().left : 0,
          leftRight: node.querySelector(':scope > div')?.getBoundingClientRect().right ?? 0,
          bodyOverflow: getComputedStyle(document.body).overflow,
        }
      })
      expect(layout.display).toBe('grid')
      expect(layout.columns.split(' ').length).toBe(2)
      expect(layout.sideOverflow).toBe('auto')
      expect(layout.sideRight).toBeGreaterThanOrEqual(layout.leftRight)
      expect(layout.bodyOverflow).toBe('hidden')

      // Every project role is on the drawing and idle, with no task cards or busy lines.
      const snapshot = await (await fetch(new URL('/api/project/snapshot', server.url))).json()
      const roles = snapshot.project.roles
      const roleCount = 2 + roles.work.length
      expect(roleCount).toBe(2)
      const nodes = page.locator('.wk svg.cv g.node')
      expect(await nodes.count()).toBe(roleCount)
      for (const [roleKey, role] of [['role:host', roles.host], ['role:pipeline', roles.pipeline]]) {
        const node = page.locator(`svg.cv g.node[data-role-key="${roleKey}"]`)
        expect(await node.count()).toBe(1)
        expect(await node.getAttribute('aria-label')).toStartWith(`Role ${role.name}, `)
      }
      expect(await page.locator('svg.cv g.tcard, svg.cv g.tstack').count()).toBe(0)
      expect(await page.locator('svg.cv g.node.busy').count()).toBe(0)
      expect(await page.locator('svg.cv g.rel.flowing').count()).toBe(0)
      const hostNode = page.locator('svg.cv g.node[data-role-key="role:host"]')
      await hostNode.hover()
      const tip = page.locator('.wp-tip')
      await tip.waitFor({ state: 'visible' })
      expect(await tip.innerText()).toContain('Idle')

      // The page adds no prompt; "Nothing in progress" belongs only to a projects card.
      const workText = await page.locator('.wk').innerText()
      expect(workText).not.toContain('Nothing in progress')
      expect(workText).not.toContain('Nothing needs you')
      expect(workText).not.toContain('Start a task')
      expect(workText).not.toContain('What would you like')
      expect(await page.locator('.wk').getByText('Nothing in progress', { exact: true }).count()).toBe(0)

      const staff = page.locator('section.panel[aria-label="Staff"]')
      await staff.waitFor()
      expect(await staff.locator('.sr2[data-staff="staff:worker"]').count()).toBe(1)
      const staffText = await staff.innerText()
      expect(staffText).toContain('Worker')
      expect(staffText).toContain('Waiting for work')
      const pipeline = page.locator('section.panel.pipe[aria-label="Pipeline"]')
      await pipeline.waitFor()
      expect(await pipeline.locator('.pipet').getAttribute('aria-label')).toMatch(/^Pipeline · 0 changes/u)
    } finally {
      if (browser) await browser.close()
      server.stop()
    }
  }, 30_000))
