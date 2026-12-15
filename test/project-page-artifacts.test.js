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
      const page = browser.page
      // The stepper is view-only: walk its steps to the one acceptance.
      for (const [button, heading] of [
        ['Draft roles', '2. Roles'],
        ['Draft staff', '3. Staff'],
        ['Draft the workflow', '4. Workflow'],
        ['Review everything', '5. Activate'],
      ]) {
        yield* Effect.promise(() => page.getByRole('button', { name: button, exact: true }).click())
        yield* Effect.promise(() => page.getByRole('heading', { name: heading, exact: true }).waitFor())
      }
      yield* Effect.promise(() => page.route('**/api/project/submissions', async (route) => {
        sent = route.request().postDataJSON()
        await route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
      }))
      const panel = page.getByRole('region', { name: 'Activate' })
      const counts = panel.locator('[aria-label="Onboarding counts"]')
      yield* Effect.promise(() => counts.waitFor())
      const words = yield* Effect.promise(() => counts.innerText())
      expect(words).toContain('directions')
      expect(words).toContain('roles')
      expect(words).toContain('staff')
      expect(words).toContain('relations')
      yield* Effect.promise(() => panel.getByText('Activating starts the work.', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => panel.locator('[aria-label="Approved artifacts"]').count())).toBe(0)
      expect(yield* Effect.promise(() => panel.locator('[aria-label="Approved files"]').count())).toBe(0)
      expect(yield* Effect.promise(() => panel.getByRole('button', { name: 'Review activation files', exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => panel.getByText('Report', { exact: true }).count())).toBe(0)
      expect(yield* Effect.promise(() => panel.getByText('Source', { exact: true }).count())).toBe(0)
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
