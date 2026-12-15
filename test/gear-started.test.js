// After onboarding the gear's Settings section and a staffing arrangement are read-only: no
// settings form, no staffing editor, and every value stays visible. Changes go through the host.
import { expect, test } from 'bun:test'
import { dirname } from 'node:path'
import { Effect, Schema } from 'effect'
import { assignProposalReview } from '../core/actions/proposal.ts'
import { readOpenProject } from '../core/actions/staff-session.ts'
import {
  ModelName, ProposalKey, ProposalValue, StaffingPlan, boundHostSession, projectStaffing, settingsOf, settingsVersion,
} from '../core/schema/project.ts'
import { journalGuidance } from '../core/services/project.ts'
import { create, open, startFixtureSession, startTestServer, withJournal } from '../src/store/project.probe.ts'
import { cliProposal, evidence, majorRisk } from '../src/store/proposal.probe.ts'
import { activateTasks } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const gitOwner = (dir) => {
  expect(Bun.spawnSync(['git', 'init', '-q', dir]).exitCode).toBe(0)
  expect(Bun.spawnSync(['git', '-C', dir, 'config', 'user.name', 'Owner']).exitCode).toBe(0)
}

test('the started gear shows Project settings read-only without a form', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const live = (yield* startFixtureSession(journal, active)).state
    const project = yield* readOpenProject(journal)
    expect(project.phase._tag).toBe('Started')
    const guidance = journalGuidance(journal).snapshot()
    const settings = settingsOf(project, guidance)
    const accepted = settingsVersion(project, guidance)
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#board', server.url).href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(live.read)))
      yield* Effect.promise(() => page.locator('.board-page').waitFor())
      yield* Effect.promise(() => page.locator('button[aria-label="Settings"]').click())
      const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
      yield* Effect.promise(() => dialog.waitFor())
      const section = dialog.locator('section[aria-label="Project settings"]')
      yield* Effect.promise(() => section.waitFor())
      const text = yield* Effect.promise(() => section.innerText())
      expect(text).toContain('Version')
      expect(text).toContain(accepted
        ? `v${accepted.number} · accepted in ${accepted.acceptedIn}`
        : 'Built-in defaults')
      expect(text).toContain('Retry limit')
      expect(text).toContain(String(settings.retryLimit))
      expect(text).toContain('Host wait')
      expect(text).toContain(`${settings.hostWait} minutes`)
      expect(text).toContain('read-only')
      expect(text).toContain('host')
      expect(text).toContain('applies at once')
      expect(yield* Effect.promise(() => section.locator('form, input, select, textarea, button').count())).toBe(0)
      expect(text).not.toContain('Apply settings')
      expect(text).not.toContain('Send for review')
      // Browser preferences stay available beside the read-only project settings.
      yield* Effect.promise(() => dialog.getByRole('group', { name: 'Theme', exact: true }).getByRole('button', { name: 'Dark', exact: true }).waitFor())
      yield* Effect.promise(() => dialog.getByRole('checkbox', { name: /Play a sound/u }).waitFor())
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 90_000)

test('a started project shows a staffing proposal read-only with every plan value', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const dir = dirname(dirname(path))
    gitOwner(dir)
    const opened = yield* create(journal)
    const active = yield* activateTasks(journal, opened.state)
    const live = (yield* startFixtureSession(journal, active)).state
    const plan = projectStaffing(live)
    if (!plan) throw new Error('Expected the accepted staffing plan')
    const changedStaff = new Map([...plan.staff].map(([key, member]) => [key,
      { ...member, model: ModelName.make('readonly-model') }]))
    const encoded = Schema.encodeSync(StaffingPlan)({ staff: changedStaff, subscriptions: plan.subscriptions })
    const value = { _tag: 'Staffing', ...Schema.decodeUnknownSync(StaffingPlan)(encoded) }
    const proposalKey = ProposalKey.make('proposal:started-staffing')
    const line = { line: 'Proposal', key: proposalKey }
    const hostSession = boundHostSession(live)
    if (!hostSession) throw new Error('Expected the bound host session')
    const asHost = { _tag: 'Host', session: hostSession }
    const wire = Schema.encodeSync(ProposalValue)(value)
    const openedProposal = yield* cliProposal(journal, live, { ...line, move: 'open', input: {
      subject: { _tag: 'Onboarding' }, previous: { _tag: 'None' }, value: wire } }, asHost)
    const submitted = yield* cliProposal(journal, openedProposal.state, { ...line, move: 'submit',
      input: { value: wire } }, asHost)
    const draft = submitted.state.proposals.get(proposalKey)
    if (!draft) throw new Error('Missing staffing proposal')
    const assigned = yield* assignProposalReview(journal, draft, hostSession, submitted.state.read)
    const reviewed = yield* cliProposal(journal, assigned.state, { ...line, move: 'review',
      input: { facts: evidence('Holds', 'Staffing'), risk: majorRisk('A staff model changes.') } },
    { _tag: 'Review', session: hostSession, ...line, queuedIn: draft.changedIn })
    expect(reviewed.state.proposals.get(proposalKey)?.phase._tag).toBe('WaitingForOwner')
    const project = yield* readOpenProject(journal)
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#waits', server.url).href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(project.read)))
      const section = page.locator('section[aria-label="Staffing arrangement"]')
      yield* Effect.promise(() => section.waitFor())
      const text = yield* Effect.promise(() => section.innerText())
      for (const words of [
        'Cost per one project', 'fixed · test', 'No estimate',
        'Worker', 'Model', 'readonly-model',
        'Launch command', 'agent',
        'Custom instruction', 'None',
        'Subscription', 'Allowed subagents', '2',
        'Subagent model', 'test-model', 'Subagent roles',
      ]) expect(text).toContain(words)
      expect(yield* Effect.promise(() => section.locator('form, input, select, textarea, button').count())).toBe(0)
      expect(yield* Effect.promise(() => section.locator('[aria-label="Assigned roles"] li').count())).toBeGreaterThan(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 90_000)
