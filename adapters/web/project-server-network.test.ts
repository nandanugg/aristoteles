import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { Schema } from 'effect'
import { AiStaff } from '../../core/schema/project.ts'
import { startProjectServer, ownHost, ownOrigin, networkAddresses } from './project-server.ts'
import { host, owner, pipeline, staff, subscription, withJournal } from '../../src/store/project.probe.ts'

test('the served project accepts this machine and rejects foreign host and page origins', () => withJournal(async (path) => {
  const dir = dirname(path)
  mkdirSync(dir, { recursive: true })
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const port = Number(server.url.port)
    const page = await fetch(server.url)
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('id="app"')
    for (const path of ['', 'app.js', 'style.css', 'onboarding.css',
      'vendor/role-icons.js', 'vendor/xterm.js', 'vendor/xterm.css', 'vendor/addon-fit.js']) {
      const file = await fetch(new URL(path, server.url))
      expect(file.status, path).toBe(200)
      expect(file.headers.get('content-security-policy'), path).toBe("frame-ancestors 'none'")
      expect(file.headers.get('x-frame-options'), path).toBe('DENY')
    }
    // A link-local address names one interface, not this machine; it is not offered.
    expect(networkAddresses().every((address) =>
      !address.includes('%') && !/^fe80:/iu.test(address) && !/^169\.254\./u.test(address))).toBe(true)
    // Every printed URL, the loopback one and each interface address, serves the page.
    for (const url of server.urls) {
      const served = await fetch(url)
      expect(served.status, url.href).toBe(200)
      expect(await served.text(), url.href).toContain('id="app"')
    }

    const snapshot = await fetch(new URL('api/project/snapshot', server.url))
    expect(snapshot.status).toBe(200)

    const foreignHost = await fetch(server.url, { headers: { host: `attacker.invalid:${port}` } })
    expect(foreignHost.status).toBe(403)

    const foreignOrigin = await fetch(new URL('api/project/submissions', server.url), {
      method: 'POST', headers: { origin: `http://attacker.invalid:${port}`, 'content-type': 'application/json' },
      body: '{}',
    })
    expect(foreignOrigin.status).toBe(403)

    const missingTerminalOrigin = await fetch(new URL('api/project/terminal', server.url))
    expect(missingTerminalOrigin.status).toBe(403)
    // A GET with the page's Origin reaches the handler and gets the same 403, not a 405.
    const terminalGet = await fetch(new URL('api/project/terminal', server.url), {
      headers: { origin: server.url.origin },
    })
    expect(terminalGet.status).toBe(403)

    const loopbackRequest = new Request(`http://127.0.0.1:${port}/`, { headers: { host: `127.0.0.1:${port}` } })
    expect(ownHost(loopbackRequest, port)).toBe(true)
    expect(ownOrigin(new Request(loopbackRequest, { headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` } }), port)).toBe(true)
    expect(ownOrigin(new Request(loopbackRequest, { headers: { host: `127.0.0.1:${port}`, origin: `http://localhost:${port}` } }), port)).toBe(false)

    const admitted = networkAddresses()[0]
    if (admitted) {
      const host = admitted.includes(':') ? `[${admitted}]` : admitted
      const request = new Request(`http://${host}:${port}/`, { headers: { host: `${host}:${port}` } })
      expect(ownHost(request, port)).toBe(true)
      expect(ownOrigin(new Request(request, { headers: { host: `${host}:${port}`, origin: `http://${host}:${port}` } }), port)).toBe(true)
    }
  } finally { server.stop() }
}))

// The empty served page opens once, for the directory's Git user. A crafted opening that names
// another owner is refused through the same route, before the journal keeps anything.
test('the empty served page opens only for the configured Git owner', () => withJournal(async (path) => {
  const dir = dirname(path)
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', owner.name]).exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const snapshot = new URL('api/project/snapshot', server.url)
    expect(await (await fetch(snapshot)).json()).toEqual({ project: null, events: [] })
    const opening = { owner, roles: [host, pipeline], staff: Schema.encodeSync(AiStaff)(staff), subscription }
    const post = (name: string) => fetch(new URL('api/project/submissions', server.url), {
      method: 'POST', headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ line: 'Project', move: 'open', read: 0, input: {
        ...opening, owner: { ...owner, name },
      } }),
    })
    expect((await post('Another person')).status).toBe(403)
    expect(await (await fetch(snapshot)).json()).toEqual({ project: null, events: [] })
    expect((await post(owner.name)).status).toBe(200)
    expect((await post(owner.name)).status).toBe(409)
    expect(await (await fetch(snapshot)).json()).toMatchObject({
      project: { owner, phase: { _tag: 'Onboarding' } },
      events: [{ line: 'Project', move: 'open' }],
    })
  } finally { server.stop() }
}))
