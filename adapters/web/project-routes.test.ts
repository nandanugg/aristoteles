import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Effect } from 'effect'
import { create, open, startFixtureSession, startTestServer, withJournal } from '../../src/store/project.probe.ts'

const gitInit = (path: string) => {
  const dir = dirname(dirname(path))
  mkdirSync(dir, { recursive: true })
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
}

test('/projects serves the page shell with the work page stylesheet after style.css', () => withJournal(async (path) => {
  gitInit(path)
  const server = await startTestServer(path, {}, 0)
  try {
    const page = await fetch(new URL('/projects', server.url))
    expect(page.status).toBe(200)
    expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(page.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(page.headers.get('x-frame-options')).toBe('DENY')
    const html = await page.text()
    expect(html).toContain('id="app"')
    const style = html.indexOf('<link rel="stylesheet" href="/style.css">')
    const workPage = html.indexOf('<link rel="stylesheet" href="/work-page.css">')
    expect(style).toBeGreaterThanOrEqual(0)
    expect(workPage).toBeGreaterThan(style)
  } finally { server.stop() }
}))

test('/work-page.css serves the work page stylesheet with the page style tokens', () => withJournal(async (path) => {
  gitInit(path)
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('/work-page.css', server.url))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/css; charset=utf-8')
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    const css = await response.text()
    expect(css).toContain('.wp-topbar')
    expect(css).toContain('var(--text)')
    expect(css).toContain('var(--surface)')
  } finally { server.stop() }
}))

test('/api/project/threads returns an empty no-store map when the project has only a pane session', () => withJournal(async (path) => {
  gitInit(path)
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const created = yield* create(journal)
    yield* startFixtureSession(journal, created.state)
  })))
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('/api/project/threads', server.url))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ threads: {} })
  } finally { server.stop() }
}))

test('/ serves the page shell', () => withJournal(async (path) => {
  gitInit(path)
  const server = await startTestServer(path, {}, 0)
  try {
    const page = await fetch(server.url)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('id="app"')
  } finally { server.stop() }
}))

test('/chime.wav serves the vendored alert sound as audio', () => withJournal(async (path) => {
  gitInit(path)
  const server = await startTestServer(path, {}, 0)
  try {
    const response = await fetch(new URL('/chime.wav', server.url))
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('audio/wav')
    const bytes = new Uint8Array(await response.arrayBuffer())
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE')
  } finally { server.stop() }
}))
