import { expect, test } from 'bun:test'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { startProjectServer, ownHost, ownOrigin, networkAddresses } from './project-server.ts'
import { withJournal } from '../../src/store/project.probe.ts'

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
    for (const path of ['', 'app.js', 'style.css']) {
      const file = await fetch(new URL(path, server.url))
      expect(file.status).toBe(200)
      expect(file.headers.get('content-security-policy')).toBe("frame-ancestors 'none'")
      expect(file.headers.get('x-frame-options')).toBe('DENY')
    }
    // A link-local address names one interface, not this machine; it is not offered.
    expect(networkAddresses().every((address) => !address.includes('%') && !/^fe80:/iu.test(address))).toBe(true)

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
