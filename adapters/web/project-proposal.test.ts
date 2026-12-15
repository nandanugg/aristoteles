import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { chromium } from 'playwright'
import { dirname } from 'node:path'
import { assignProposalReview } from '../../core/actions/proposal.ts'
import { readOpenProject } from '../../core/actions/staff-session.ts'
import { Direction, type Project, ProposalKey, ProposalValue } from '../../core/schema/project.ts'
import { create, open, session, startFixtureSession, startTestServer, withJournal } from '../../src/store/project.probe.ts'
import { cliProposal, evidence, majorRisk } from '../../src/store/proposal.probe.ts'
import { activateTasks } from '../../src/store/task.probe.ts'
import { cliQuestion, ownerAuthority } from '../../src/store/question.probe.ts'
import { proposalTitle } from './app/project-proposal.ts'

// 4a adds a Role proposal arm; its card title is the name the proposal carries.
test('a Role proposal is titled by the name it carries', () => {
  const value = Schema.decodeUnknownSync(ProposalValue)({
    _tag: 'Role', name: 'Writer', icon: 'https://example.test/icons/writer.svg',
    summary: { lead: 'Writes the project’s documentation', points: ['The handbook covers each project area.'] },
    introduction: 'Turn the project’s guidance into clear pages.',
    duties: ['Write the handbook'],
  })
  expect(proposalTitle(null as unknown as Project, value)).toBe('Writer')
})

// A Major proposal waits for the owner after activation, and an open question waits for the
// owner's answer. Both are shown read-only with tell-the-host wording.
const seed = (path: string) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
  const journal = yield* open(path)
  const opened = yield* create(journal)
  yield* startFixtureSession(journal, yield* activateTasks(journal, opened.state))
  const project = yield* readOpenProject(journal)
  const prior = [...project.proposals.values()].find((proposal) =>
    proposal.phase._tag === 'Accepted' && proposal.subject.value._tag === 'Direction')
  if (!prior || prior.phase._tag !== 'Accepted' || prior.subject.value._tag !== 'Direction')
    return yield* Effect.die('Expected an accepted direction')
  const before = prior.subject.value
  const changed = Schema.decodeUnknownSync(Direction)({
    ...Schema.encodeSync(Direction)(before),
    summary: {
      lead: 'The direction’s purpose changes for the owner.',
      points: ['The supporting point changes too.'],
    },
  })
  const key = ProposalKey.make('proposal:major-direction')
  const line = { line: 'Proposal' as const, key }
  const drafted = yield* cliProposal(journal, project, {
    ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' },
      previous: { _tag: 'Version', version: { kind: 'Direction', name: before.name, number: prior.phase.number } },
      value: changed,
    },
  })
  const submitted = yield* cliProposal(journal, drafted.state, { ...line, move: 'submit', input: { value: changed } })
  const proposal = submitted.state.proposals.get(key)
  if (!proposal) return yield* Effect.die('Expected the submitted proposal')
  const assigned = yield* assignProposalReview(journal, proposal, session, submitted.state.read)
  const reviewed = yield* cliProposal(journal, assigned.state, {
    ...line, move: 'review', input: { facts: evidence('Holds', 'Direction'), risk: majorRisk('The direction’s purpose changes.') },
  }, { _tag: 'Review', session, ...line, queuedIn: proposal.changedIn })
  expect(reviewed.state.proposals.get(key)?.phase._tag).toBe('WaitingForOwner')
  yield* cliQuestion(journal, ownerAuthority, 'question', 'owner', reviewed.state.read, Bun.YAML.stringify({
    key: 'question:owner-direction',
    text: 'Which wording should the work use?',
    expects: { _tag: 'ShortAnswer' },
    owner: { _tag: 'Project' },
  }))
  return { state: yield* readOpenProject(journal), changed }
})))

test('a waiting Major proposal shows its change and review facts with no decision control', () =>
  withJournal(async (path) => {
    const dir = dirname(dirname(path))
    expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
    expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
    const fixture = await seed(path)
    const server = await startTestServer(path, {}, 0)
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage()
      await page.goto(new URL('#waits', server.url).href)
      await page.waitForFunction((read) =>
        Number(document.querySelector('[data-read]')?.getAttribute('data-read') ?? 0) >= read,
      Number(fixture.state.read))
      const card = page.locator('.waits-list article.review-stage')
        .filter({ hasText: 'The direction’s purpose changes for the owner.' })
      await card.waitFor()
      const text = await card.innerText()
      expect(text).toContain('Major — The direction’s purpose changes.')
      expect(text).toContain('Review facts')
      expect(text).toContain('Tell the host what you decide.')
      for (const name of ['Accept', 'Send back', 'Remove'])
        expect(await card.getByRole('button', { name, exact: true }).count()).toBe(0)
      expect(await card.locator('form, input, select, textarea').count()).toBe(0)

      // The question waits read-only too: its text and tell-the-host wording only.
      const question = page.locator('.waits-list .question')
      await question.waitFor()
      const questionText = await question.innerText()
      expect(questionText).toContain('Which wording should the work use?')
      expect(questionText.toLowerCase()).toContain('tell the host')
      expect(await question.locator('form, input, select, textarea, button').count()).toBe(0)

      // R19: after onboarding the main page takes no owner decision.
      const main = page.locator('main')
      expect(await main.locator('form, input, select, textarea').count()).toBe(0)
      for (const name of ['Accept', 'Send back', 'Remove', 'Answer'])
        expect(await main.getByRole('button', { name, exact: true }).count()).toBe(0)

      // The directions modal shows the same review judgement and facts, read-only.
      await page.locator('ul.picker button').filter({ hasText: 'Directions' }).click()
      const directions = page.locator('section[aria-label="Directions"]')
      await directions.waitFor()
      const directionCard = directions.locator('button.review-card')
        .filter({ hasText: 'Write a document' }).first()
      await directionCard.click()
      const dialog = page.getByRole('dialog', { name: 'Direction', exact: true })
      await dialog.getByRole('heading', { name: fixture.changed.name, exact: true }).waitFor()
      const dialogText = await dialog.innerText()
      expect(dialogText).toContain('Major — The direction’s purpose changes.')
      expect(dialogText).toContain('Tell the host what you decide.')
      for (const name of ['Accept', 'Send back', 'Remove'])
        expect(await dialog.getByRole('button', { name, exact: true }).count()).toBe(0)
      expect(await dialog.locator('form, input, select, textarea').count()).toBe(0)
    } finally {
      await browser.close()
      server.stop()
    }
  }), 60_000)
