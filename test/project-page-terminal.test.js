// The work page Watch terminal is watch-only: the staff card's Watch button opens the pane
// dialog with no input or key controls, Fit to box stays client-side, the page sends only
// Read requests, and Close dismisses the dialog. The server transport refusals for the retired
// Write/Key/Resize messages are owned by adapters/web/project-terminal.test.ts.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { chromium } from 'playwright'
import { observeSession, readOpenProject } from '../core/actions/staff-session.ts'
import { Address, StaffSessionKey, staffedIn } from '../core/schema/project.ts'
import { bootstrapSocket } from '../adapters/live/bootstrap.ts'
import { create, open, session, startSession, startTestServer, withJournal } from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'

const mux = (dir, ...args) =>
  Bun.spawnSync(['tmux', '-f', '/dev/null', '-L', bootstrapSocket(dir), ...args])

const watchedKey = StaffSessionKey.make('session:' + '2'.repeat(32))

const booted = (dir, key) => {
  const run = key.slice('session:'.length)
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
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('the work page Watch terminal renders watch-only and sends only Read requests', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  gitOwner(dir)
  const pane = booted(dir, watchedKey)
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const ended = yield* observeSession(journal, active, session.key, 'Ended')
    yield* startSession(journal, ended.state, {
      key: watchedKey, staff: session.staff, address: { _tag: 'Pane', id: Address.Pane.make(pane) },
      staffedIn: staffedIn(ended.state),
    })
  })))
  const project = await Effect.runPromise(Effect.scoped(open(path, 'Read').pipe(
    Effect.flatMap(readOpenProject))))
  const server = await startTestServer(path, {}, 0)
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    // Watch the terminal requests: only Read may leave the page.
    const sent = []
    page.on('request', (request) => {
      if (new URL(request.url()).pathname !== '/api/project/terminal') return
      try { sent.push(JSON.parse(request.postData() ?? '{}')._tag) } catch { sent.push('unreadable') }
    })
    await page.goto(server.url.href)
    await page.waitForFunction((read) =>
      Number(document.querySelector('[data-read]')?.getAttribute('data-read') ?? 0) >= read,
    Number(project.read))
    const watch = page.getByRole('button', { name: 'Watch', exact: true })
    await watch.waitFor()
    await watch.click()
    const dialog = page.getByRole('dialog', { name: /Terminal · Worker/u })
    await dialog.waitFor()
    await dialog.getByText(/pane %/u).waitFor()
    await dialog.getByText(/runs · open/u).waitFor({ timeout: 5000 })
    await dialog.locator('.xterm').waitFor()

    // Zero input or key controls: no Page up/down buttons, no form, input or select, and no
    // editable textarea. xterm.js creates one helper textarea for its own clipboard work; it
    // is disabled and read-only.
    expect(await dialog.locator('.term-scroll').count()).toBe(0)
    expect(await dialog.getByRole('button', { name: 'Page up', exact: true }).count()).toBe(0)
    expect(await dialog.getByRole('button', { name: 'Page down', exact: true }).count()).toBe(0)
    expect(await dialog.locator('form, input, select').count()).toBe(0)
    const textareas = await dialog.locator('textarea').evaluateAll((nodes) =>
      nodes.map((node) => ({
        className: node.className,
        disabled: node.disabled,
        readOnly: node.readOnly,
        tabIndex: node.tabIndex,
      })))
    for (const textarea of textareas) {
      expect(textarea.className).toContain('xterm-helper-textarea')
      expect(textarea.disabled).toBe(true)
      expect(textarea.readOnly).toBe(true)
      expect(textarea.tabIndex).toBe(-1)
    }
    expect(await dialog.locator('textarea').evaluateAll((nodes) =>
      nodes.filter((node) => !node.disabled && !node.readOnly).length)).toBe(0)

    // Fit to box scales the capture client-side only: it sends no request and leaves the
    // staff pane's tmux geometry unchanged, and the page still sends only Read.
    const paneSize = () => mux(dir, 'display-message', '-p', '-t', pane, '#{pane_width}x#{pane_height}').stdout.toString().trim()
    const sizeBefore = paneSize()
    const requestsBefore = sent.length
    await dialog.getByRole('button', { name: 'Fit to box', exact: true }).click()
    await Bun.sleep(300)
    expect(paneSize()).toBe(sizeBefore)
    expect(sent.slice(requestsBefore).every((tag) => tag === 'Read')).toBe(true)
    await dialog.getByText(/runs · open/u).waitFor()
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every((tag) => tag === 'Read')).toBe(true)

    await dialog.getByRole('button', { name: 'Close', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
  } finally {
    await browser.close()
    server.stop()
    mux(dir, 'kill-server')
  }
}), 60_000)
