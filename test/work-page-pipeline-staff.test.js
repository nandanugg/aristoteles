// End-to-end smoke for the started work page: the screen draws with its live pipeline bar
// and staff sidebar from a real journal and server. Detailed pipeline, staff, usage,
// liveness and alert claims live in the unit tests beside their components and adapters.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { chromium } from 'playwright'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { ProposalKey, ProposalValue } from '../core/schema/project.ts'
import {
  create, open, startFixtureSession, startTestServer, withJournal,
} from '../src/store/project.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { cliProposal } from '../src/store/proposal.probe.ts'

test('the started work page screen runs with pipeline/staff data', () =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const project = await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const journal = yield* open(path)
      const created = yield* create(journal)
      const active = yield* activateTasks(journal, created.state)
      yield* startFixtureSession(journal, active)
      const state = yield* readOpenProject(journal)
      const writer = Schema.decodeUnknownSync(ProposalValue)({
        _tag: 'Role', name: 'Writer', icon: 'https://example.test/roles/writer.svg',
        summary: { lead: 'Write the assigned result.', points: ['Write the assigned result.'] },
        introduction: 'Read the direction before working.', duties: ['Write the assigned result.'],
      })
      yield* cliProposal(journal, state, {
        line: 'Proposal', key: ProposalKey.make('proposal:writer'), move: 'open',
        input: {
          subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' },
          value: Schema.encodeSync(ProposalValue)(writer),
        },
      })
      return yield* readOpenProject(journal)
    })))
    const server = await startTestServer(path, {}, 0)
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage()
      await page.goto(new URL(server.url).href)
      await page.waitForFunction((read) =>
        Number(document.querySelector('[data-read]')?.getAttribute('data-read') ?? 0) >= read,
      Number(project.read))
      await page.locator('.wk').waitFor()
      await page.locator('section[aria-label="Pipeline"] .cc').first().waitFor()
      await page.locator('section[aria-label="Staff"] .sr2').first().waitFor()
      expect(await page.locator('.page-status').textContent()).toBe('')
    } finally {
      await browser.close()
      server.stop()
    }
  }), 60_000)
