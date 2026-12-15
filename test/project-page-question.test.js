import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openProjectPage } from './browser/project-first-task.check.js'
import { stopPageServer, trackPageServer, watchPageServers } from './page-server.ts'
import { owner, host, openingStaff, pipeline, staff, subscription } from '../src/store/project.probe.ts'

watchPageServers()
const bin = resolve(import.meta.dir, '../bin/work.js')
const quote = (word) => "'" + word.replaceAll("'", "'\\''") + "'"
const until = async (read, description) => {
  const deadline = Date.now() + 10000
  do {
    const value = await read()
    if (value) return value
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error('Did not observe ' + description)
}

// The shipped CLI opens and serves the project; the test drives the page only through the
// URL the server prints and the journal through work's own commands and HTTP endpoints.
const projectPage = async (name) => {
  const scratch = mkdtempSync(join(tmpdir(), 'project-page-' + name + '-'))
  const dir = join(scratch, 'repo')
  const db = join(dir, '.work', 'test')
  const captures = join(scratch, 'launches')
  const path = join(scratch, 'bin')
  mkdirSync(dir)
  mkdirSync(captures, { mode: 0o700 })
  mkdirSync(path)
  const launch = join(scratch, 'local-session')
  const realTmux = Bun.which('tmux')
  if (!realTmux) throw new Error('tmux is required')
  writeFileSync(join(path, 'tmux'), `#!/bin/sh\nexec ${quote(realTmux)} "$@"\n`, { mode: 0o700 })
  writeFileSync(launch, `#!/bin/sh
umask 077
key=$(printf '%s' "$ARISTOTELES_SESSION" | cut -c 9-)
if [ -n "$ARISTOTELES_LAUNCH_NONCE" ]; then
  ${quote(process.execPath)} ${quote(bin)} session ack "$ARISTOTELES_SESSION" > ${quote(captures)}/"$key.intro" || exit
fi
printf '%s' "$ARISTOTELES_TOKEN" > ${quote(captures)}/"$key.token"
exec sleep 90
`, { mode: 0o700 })
  const env = { ...process.env, PATH: path + ':' + process.env.PATH,
    WORK_DIR: dir, WORK_NO_OPEN: '1' }
  for (const key of ['TMUX', 'TMUX_PANE', 'ARISTOTELES_SESSION', 'ARISTOTELES_TOKEN']) delete env[key]
  // Before activation the runner is the starting process's own address.
  env.TMUX_PANE = '%1'
  const call = async (args, token) => {
    const child = Bun.spawn([process.execPath, bin, ...args], {
      cwd: dir, env: { ...env, ...(token ? { ARISTOTELES_TOKEN: token } : {}) },
      stdout: 'pipe', stderr: 'pipe',
    })
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
    ])
    return { out: out.replaceAll('\r', ''), err, code }
  }
  const ok = async (args, token) => {
    const result = await call(args, token)
    expect(result.err + (result.code ? result.out : '')).toBe('')
    expect(result.code).toBe(0)
    return result.out
  }
  const put = (file, input) => writeFileSync(join(dir, file), Bun.YAML.stringify(input))
  const local = { ...openingStaff(staff), roles: [host.key, pipeline.key], launch: launch + ' {session}' }
  const context = {
    dir, env, local, call, ok, put,
    url: undefined, browser: undefined,
    async start() {
      expect(Bun.spawnSync(['git', 'init', '-q'], { cwd: dir }).exitCode).toBe(0)
      expect(Bun.spawnSync(['git', 'config', 'user.name', owner.name], { cwd: dir }).exitCode).toBe(0)
      put('project.yaml', { owner, roles: { host, pipeline, work: [] }, staff: local, subscription })
      await ok(['onboard', 'open', '--project=test', '--file=project.yaml'])
      const started = await ok(['start', '--detach'])
      trackPageServer(db, dir)
      const address = /Project page (http:[^\s]+)/u.exec(started)?.[1]
      if (!address) throw new Error('Missing Project page address')
      context.url = new URL(address)
      context.browser = await openProjectPage(context.url.href)
      await context.browser.read(1)
      const launched = await ok(['session', 'launch', local.key])
      const sessionKey = /Staff session (session:[a-f0-9]+)/u.exec(launched)?.[1]
      if (!sessionKey) throw new Error('Missing launched session')
      return until(() => {
        const file = join(captures, sessionKey.slice(8) + '.token')
        return existsSync(file) && readFileSync(file, 'utf8')
      }, 'staff token')
    },
    async snapshot() {
      return (await (await fetch(new URL('/api/project/snapshot', context.url))).json())
    },
    async events(after) {
      return (await (await fetch(new URL('/api/project/events?after=' + after, context.url))).json())
    },
    post(body) {
      return fetch(new URL('/api/project/submissions', context.url), {
        method: 'POST',
        headers: { origin: context.url.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    },
    async close() {
      await context.browser?.close().catch(() => {})
      stopPageServer(db, dir)
      rmSync(scratch, { recursive: true, force: true })
    },
  }
  return context
}

test('the served page draws a staffing-proposal question on Onboarding and Waits', async () => {
  const project = await projectPage('proposal')
  try {
    const token = await project.start()
    const { browser, ok, put } = project
    const value = { _tag: 'Staffing', staff: [project.local], subscriptions: [subscription] }
    put('staffing.yaml', {
      line: 'Proposal', key: 'proposal:staffing-question', move: 'open',
      input: { subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value },
    })
    await ok(['onboard', 'submit', '--on=' + (await project.snapshot()).project.read, '--file=staffing.yaml'], token)
    put('question.yaml', {
      key: 'question:staffing', text: 'Which staffing plan?',
      expects: { _tag: 'ShortAnswer' }, owner: { _tag: 'Proposal', key: 'proposal:staffing-question' },
    })
    await ok(['question', 'owner', '--on=' + (await project.snapshot()).project.read, '--file=question.yaml'], token)
    const read = (await project.snapshot()).project.read
    await browser.read(read)
    // An open proposal question sits above the onboarding stepper, whatever step is shown;
    // the Waits screen carries the same question while it is due.
    expect(await browser.page.locator('.page-status').textContent()).toBe('')
    const stepper = browser.page.locator('.stepper')
    const questions = browser.page.locator('section.onboarding-questions')
    await questions.waitFor()
    const onboardingForm = questions.getByRole('form', { name: 'Which staffing plan?' })
    await onboardingForm.waitFor()
    await onboardingForm.getByText('Proposal · Staffing', { exact: true }).waitFor()
    expect(await browser.page.evaluate(() => {
      const asked = document.querySelector('.onboarding-questions')
      const steps = document.querySelector('.stepper')
      return asked !== null && steps !== null &&
        (asked.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
    })).toBe(true)

    // The same card on the Waits screen reads the proposal too; both call sites used to
    // omit the project prop and threw during render.
    await browser.page.getByRole('button', { name: /^Waits for you/u }).click()
    const waitForm = browser.page.getByRole('form', { name: 'Which staffing plan?' })
    await waitForm.waitFor()
    await waitForm.getByText('Proposal · Staffing', { exact: true }).waitFor()
    await browser.page.getByText('on Staffing arrangement', { exact: false }).waitFor()
    expect(await browser.page.locator('.page-status').textContent()).toBe('')

    await browser.page.getByRole('button', { name: 'Onboarding', exact: true }).click()
    await browser.page.getByRole('heading', { name: /Set up /u }).waitFor()
    await stepper.waitFor()
    await onboardingForm.waitFor()
    expect(await browser.page.locator('.page-status').textContent()).toBe('')
    // The Waits screen still carries the question after the redraw.
    await browser.page.getByRole('button', { name: /^Waits for you/u }).click()
    await waitForm.waitFor()
    await Bun.sleep(150)
    expect(await waitForm.count()).toBe(1)
  } finally {
    await project.close()
  }
}, 90_000)

test('a stale owner choice refreshes the served page and keeps the refusal', async () => {
  const project = await projectPage('stale')
  let releaseEvents
  try {
    const token = await project.start()
    const { browser, ok, put } = project
    const question = 'Which wording should the work use?'
    put('question.yaml', {
      key: 'question:stale', text: question,
      expects: { _tag: 'ShortAnswer' }, owner: { _tag: 'Project' },
    })
    await ok(['question', 'owner', '--on=' + (await project.snapshot()).project.read, '--file=question.yaml'], token)
    const form = browser.page.getByRole('form', { name: question })
    await form.waitFor()
    const before = (await project.snapshot()).project.read

    // Hold the event poll: only the submission's own refresh can move the page from here.
    let eventsHeld
    const held = new Promise((resolve) => { eventsHeld = resolve })
    const released = new Promise((resolve) => { releaseEvents = resolve })
    await browser.page.route(/\/api\/project\/events\?/u, async (route) => {
      eventsHeld()
      await released
      return route.continue()
    })
    await held

    // The owner answers outside the page. The page still reads the earlier state.
    const external = await project.post({
      read: before, line: 'Question', owner: { _tag: 'Project' }, key: 'question:stale',
      move: 'answer', input: { answer: { _tag: 'ShortAnswer', text: 'The host’s wording.' } },
    })
    expect(external.ok).toBe(true)
    const after = (await project.snapshot()).project.read
    expect(after).toBeGreaterThan(before)
    expect(await browser.readNow()).toBe(before)

    await form.getByRole('textbox', { name: 'Answer' }).fill('The page’s older wording.')
    await form.getByRole('button', { name: 'Answer', exact: true }).click()

    // The 409's submission path fetches the snapshot and replaces the fold before it returns.
    await browser.read(after)
    await form.waitFor({ state: 'hidden' })
    const banner = browser.page.locator('#page-refusal')
    const refusal = browser.page.locator('[data-page-refusal-text]')
    await banner.waitFor()
    expect(await refusal.textContent()).toContain('The addressed record changed after it was read.')
    expect(await browser.page.locator('.page-status').textContent()).toBe('')

    // The next poll does not erase the refusal.
    releaseEvents()
    await Bun.sleep(200)
    expect(await banner.isVisible()).toBe(true)
    expect(await refusal.textContent()).toContain('The addressed record changed after it was read.')
    expect(await browser.readNow()).toBeGreaterThanOrEqual(after)

    await browser.page.getByRole('button', { name: 'Dismiss', exact: true }).click()
    await banner.waitFor({ state: 'hidden' })
  } finally {
    releaseEvents?.()
    await project.close()
  }
}, 90_000)

test('a render error is named on the page and the next poll draws it again', async () => {
  const project = await projectPage('render-error')
  try {
    const token = await project.start()
    const { browser, ok, put } = project

    // Break the next render's element creation without touching the journal or the poll.
    await browser.page.evaluate(() => {
      const create = document.createElementNS.bind(document)
      window.__breakDraw = false
      document.createElementNS = (...args) => {
        if (window.__breakDraw) throw new Error('forced draw failure')
        return create(...args)
      }
    })
    await browser.page.evaluate(() => { window.__breakDraw = true })
    const text = 'Does the page name a failed draw?'
    put('question.yaml', {
      key: 'question:draw', text,
      expects: { _tag: 'ShortAnswer' }, owner: { _tag: 'Project' },
    })
    await ok(['question', 'owner', '--on=' + (await project.snapshot()).project.read, '--file=question.yaml'], token)
    const after = (await project.snapshot()).project.read

    // The draw threw. A later poll may already have reused the partial tree and drawn the
    // question before this sample, so read the read, card and status together in one page
    // task and assert the invariant for whichever state is current: a page never claims a
    // read whose card it did not draw. A failed draw leaves the read behind with the error
    // named; a successful retry advances it with the card present and the error cleared.
    // Another event (a session observation) can land between the setup and the question, so
    // a read behind `after` is a successfully drawn earlier state, not necessarily the first.
    await browser.page.waitForFunction(() => document.querySelector('.page-status')?.textContent?.includes('could not draw'))
    const observed = await browser.page.evaluate((text) => ({
      read: Number(document.querySelector('#app')?.getAttribute('data-read') ?? 0),
      status: document.querySelector('.page-status')?.textContent ?? '',
      card: [...document.querySelectorAll('form')].some((form) => form.getAttribute('aria-label') === text),
    }), text)
    if (observed.read >= after) {
      expect(observed.card).toBe(true)
      expect(observed.status).toBe('')
    } else {
      expect(observed.read).toBeLessThan(after)
      expect(observed.card).toBe(false)
      expect(observed.status).toContain('could not draw')
    }

    // The next poll retries the same fold; once the draw succeeds the read and the card arrive.
    await browser.page.evaluate(() => { window.__breakDraw = false })
    await browser.read(after)
    await browser.page.getByRole('form', { name: text }).waitFor()
    expect(await browser.page.locator('.page-status').textContent()).toBe('')
  } finally {
    await project.close()
  }
}, 90_000)
