// The activation panel shows only the counts and Accept and activate approves every declared artifact and the instruction files implicitly.
import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { dirname } from 'node:path'
import { startProjectServer } from '../adapters/web/project-server.ts'
import { Direction } from '../core/schema/project.ts'
import { owner, withJournal } from '../src/store/project.probe.ts'
import { direction } from '../src/store/proposal.probe.ts'
import { readyActivation } from '../src/store/project-activation.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const declared = Schema.decodeUnknownSync(Direction)({
  ...direction,
  labels: ['Audience'],
  artifacts: [
    { name: 'Report', brief: 'The published report', access: 'Write', count: 'One' },
    { name: 'Source', brief: 'The source read', access: 'Read', count: 'Many' },
  ],
})

test('the activation panel shows counts and Accept and activate approves the declared artifacts implicitly', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const f = yield* readyActivation(path, declared)
    expect(Bun.spawnSync(['git', 'init', '-q', dirname(dirname(path))]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dirname(dirname(path)), 'config', 'user.name', owner.name]).exitCode).toBe(0)
    const server = yield* Effect.promise(() => startProjectServer(dirname(dirname(path)), 'test', {}, 0))
    let browser
    let sent
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#onboarding', server.url).href))
      yield* Effect.promise(() => browser.read(Number(f.project.read)))
      yield* Effect.promise(() => browser.page.getByRole('tab', { name: 'Activation', exact: true }).dispatchEvent('click'))
      yield* Effect.promise(() => browser.page.route('**/api/project/submissions', async (route) => {
        sent = route.request().postDataJSON()
        await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
      }))
      const panel = browser.page.getByRole('region', { name: 'Activation' })
      const counts = panel.locator('[aria-label="Onboarding counts"]')
      yield* Effect.promise(() => counts.waitFor())
      const words = yield* Effect.promise(() => counts.innerText())
      expect(words).toContain('Directions')
      expect(words).toContain('Roles')
      expect(words).toContain('Staff')
      expect(words).toContain('Relations')
      expect(yield* Effect.promise(() => panel.locator('[aria-label="Approved artifacts"]').count())).toBe(0)
      expect(yield* Effect.promise(() => panel.locator('[aria-label="Approved files"]').count())).toBe(0)
      expect(yield* Effect.promise(() => panel.getByRole('button', { name: 'Review activation files', exact: true }).count())).toBe(0)
      yield* Effect.promise(() => panel.getByRole('button', { name: 'Accept and activate', exact: true }).click())
      const deadline = Date.now() + 5000
      while (sent === undefined && Date.now() < deadline) yield* Effect.promise(() => Bun.sleep(25))
      expect(sent).toMatchObject({ line: 'Project', move: 'next' })
      expect(sent.input).toMatchObject({ files: expect.any(Array) })
      expect(sent.input).not.toHaveProperty('artifacts')
    } finally {
      if (browser) {
        yield* Effect.promise(() => browser.page.unroute('**/api/project/submissions').catch(() => {}))
        yield* Effect.promise(() => browser.close())
      }
      server.stop()
    }
  })))))
