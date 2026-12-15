import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Schema } from 'effect'
import { Staff } from '../../core/schema/project.ts'
import { host, owner, pipeline, staff, subscription, withJournal, startTestServer } from '../../src/store/project.probe.ts'

// The empty served page opens once, for the name-less owner, and the opening carries the one
// staff that serves every role. This is the page's W1 start: no journal, the owner as Human,
// Host and Pipeline, and a staff whose roles cover both.
test('the empty served page can open once for the owner', () => withJournal(async (path) => {
  const dir = dirname(dirname(path))
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  const server = await startTestServer(path, {}, 0)
  try {
    const snapshot = new URL('api/project/snapshot', server.url)
    expect(await (await fetch(snapshot)).json()).toEqual({ project: null, events: [], guidance: [] })
    // The page names the owner without identifying them.
    expect(await (await fetch(new URL('api/project/owner', server.url))).json()).toEqual({ owner: 'the owner' })
    const opening = { owner, roles: { host, pipeline, work: [] }, staff: Schema.encodeSync(Staff)(staff), subscription }
    const post = () => fetch(new URL('api/project/submissions', server.url), {
      method: 'POST', headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ line: 'Project', move: 'open', read: 0, input: opening }),
    })
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(409)
    expect(await (await fetch(snapshot)).json()).toMatchObject({
      project: { owner, phase: { _tag: 'Onboarding' } },
      events: [{ line: 'Project', move: 'open' }],
    })
    const opened = await (await fetch(snapshot)).json() as {
      project: {
        roles: { host: { key: string }, pipeline: { key: string }, work: ReadonlyArray<{ key: string }> }
      }
      guidance: ReadonlyArray<{ key: string, value: { _tag: string, staff?: ReadonlyArray<{ key: string, roles: ReadonlyArray<string> }> } }>
    }
    expect(opened.project.roles.host.key).toBe(host.key)
    expect(opened.project.roles.pipeline.key).toBe(pipeline.key)
    expect(opened.project.roles.work).toEqual([])
    const plan = opened.guidance.find(({ key }) => key.startsWith('Staffing/staffing@'))!.value
    expect(plan.staff).toHaveLength(1)
    expect(plan.staff?.[0]?.roles).toEqual([host.key, pipeline.key])
  } finally {
    server.stop()
  }
}))
