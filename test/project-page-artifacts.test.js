// The activation panel approves the artifact set the owner chooses, not every declared artifact.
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
  facts: ['Audience'],
  artifacts: [
    { name: 'Report', summary: 'The published report', access: 'Write', count: 'One' },
    { name: 'Source', summary: 'The source read', access: 'Read', count: 'Many' },
  ],
})

test('the owner approves a subset of declared artifacts on the activation panel', () =>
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
      yield* Effect.promise(() => panel.getByRole('button', { name: 'Review activation files', exact: true }).click())
      const artifacts = panel.locator('[aria-label="Approved artifacts"]')
      yield* Effect.promise(() => artifacts.locator('input[type=checkbox]').first().waitFor())
      const labels = yield* Effect.promise(() => artifacts.locator('label').allInnerTexts())
      expect(labels.join('\n')).toContain('Report')
      expect(labels.join('\n')).toContain('Source')
      expect(labels.join('\n')).toContain('Write')
      expect(labels.join('\n')).toContain('Read')
      expect(yield* Effect.promise(() => artifacts.locator('input[type=checkbox]').first().isChecked())).toBe(true)
      yield* Effect.promise(() => artifacts.locator('input[type=checkbox]').nth(1).uncheck())
      yield* Effect.promise(() => panel.getByRole('button', { name: 'Approve and activate', exact: true }).click())
      const deadline = Date.now() + 5000
      while (sent === undefined && Date.now() < deadline) yield* Effect.promise(() => Bun.sleep(25))
      expect(sent).toMatchObject({ line: 'Project', move: 'next' })
      expect(sent.input.artifacts).toEqual(['Report'])
    } finally {
      if (browser) {
        yield* Effect.promise(() => browser.page.unroute('**/api/project/submissions').catch(() => {}))
        yield* Effect.promise(() => browser.close())
      }
      server.stop()
    }
  })))))
