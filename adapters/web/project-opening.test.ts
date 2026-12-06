import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Schema } from 'effect'
import { AiStaff } from '../../core/schema/project.ts'
import { host, owner, pipeline, staff, subscription, withJournal } from '../../src/store/project.probe.ts'
import { startProjectServer } from './project-server.ts'

// The empty served page opens once, for the configured Git owner, and the opening carries the
// one staff that serves every role. This is the page's W1 start: no journal, a Git-backed
// owner, Host and Pipeline, and a staff whose roles cover both.
test('the empty served page can open once for the configured owner', () => withJournal(async (path) => {
  const dir = dirname(path)
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', owner.name]).exitCode).toBe(0)
  const server = await startProjectServer(dir, { ARISTOTELES_DB: path }, 0)
  try {
    const snapshot = new URL('api/project/snapshot', server.url)
    expect(await (await fetch(snapshot)).json()).toEqual({ project: null, events: [] })
    // The opening form's owner gate reads this route: the name is the directory's Git user.
    expect(await (await fetch(new URL('api/project/owner', server.url))).json()).toEqual({ owner: owner.name })
    const opening = { owner, roles: [host, pipeline], staff: Schema.encodeSync(AiStaff)(staff), subscription }
    const post = (name: string) => fetch(new URL('api/project/submissions', server.url), {
      method: 'POST', headers: { origin: server.url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ line: 'Project', move: 'open', read: 0, input: {
        ...opening, owner: { ...owner, name },
      } }),
    })
    expect((await post(owner.name)).status).toBe(200)
    expect((await post(owner.name)).status).toBe(409)
    expect(await (await fetch(snapshot)).json()).toMatchObject({
      project: { owner, phase: { _tag: 'Onboarding' } },
      events: [{ line: 'Project', move: 'open' }],
    })
    const opened = await (await fetch(snapshot)).json() as {
      project: {
        roles: ReadonlyArray<{ key: string }>
        staffing: { staff: ReadonlyArray<{ key: string, roles: ReadonlyArray<string> }> }
      }
    }
    expect(opened.project.roles.map((role) => role.key).sort()).toEqual([host.key, pipeline.key].sort())
    expect(opened.project.staffing.staff).toHaveLength(1)
    expect(opened.project.staffing.staff[0]?.roles).toEqual([host.key, pipeline.key])
  } finally {
    server.stop()
  }
}))
