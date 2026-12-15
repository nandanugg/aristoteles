// A new staff takes the roles the host's staffing plan gives it, and the engine's staffing
// checker accepts the sent plan. The view-only Staff step shows the host first, the new staff
// with its check status, and no New staff or Remove control.
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { dirname } from 'node:path'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { OpeningRole, ProposalKey, Staff, StaffingPlan, validateStaffing } from '../core/schema/project.ts'
import {
  create, open, owner, staff, startFixtureSession, startTestServer, subscription, withJournal,
} from '../src/store/project.probe.ts'
import { cliProposal, proposeStaffing } from '../src/store/proposal.probe.ts'
import { promptDirection } from '../src/store/task.probe.ts'
import { openProjectPage } from './browser/project-first-task.check.js'

const work = (key, name) => Schema.decodeUnknownSync(OpeningRole)({
  key, name, icon: 'https://example.test/icons/' + name.toLowerCase() + '.svg',
  responsibility: { number: 1, acceptedIn: 1, value: {
    summary: { lead: `Does the ${name} work`, points: [`Does the ${name} work`] }, introduction: 'Read the brief.',
    duties: ['Do the assigned work.'],
  } },
})

test('a new staff takes a role and the staffing checker accepts the sent plan', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const writer = work('role:writer', 'Writer')
    const checker = work('role:checker', 'Checker')
    const trialHost = { ...staff, launch: 'sleep 60 # {prompt}' }
    const created = yield* create(journal, [writer, checker], trialHost)
    const host = created.state.roles.host
    const pipeline = created.state.roles.pipeline
    const rani = Schema.decodeUnknownSync(Staff)({ ...Schema.encodeSync(Staff)(staff),
      key: 'staff:rani', name: 'Rani', roles: [writer.key, checker.key], launch: 'sleep 60 # {prompt}',
      subagents: { _tag: 'Present', count: 2, model: staff.model, roles: [writer.key, checker.key] } })
    const plan = {
      staff: new Map([[trialHost.key, { ...trialHost, roles: [host.key, pipeline.key] }], [rani.key, rani]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    }
    const staffingKey = ProposalKey.make('proposal:onboarding-staffing')
    const draftedStaffing = yield* proposeStaffing(journal, created.state, plan, staffingKey)
    const staffed = (yield* cliProposal(journal, draftedStaffing.state, {
      line: 'Proposal', key: staffingKey, move: 'submit',
      input: { value: { ...Schema.encodeSync(StaffingPlan)(plan), _tag: 'Staffing' } },
    })).state
    const directionKey = ProposalKey.make('proposal:onboarding-direction')
    const draftedDirection = yield* cliProposal(journal, staffed, {
      line: 'Proposal', key: directionKey, move: 'open',
      input: { subject: { _tag: 'Onboarding' }, value: promptDirection, previous: { _tag: 'None' } },
    })
    const directed = (yield* cliProposal(journal, draftedDirection.state, {
      line: 'Proposal', key: directionKey, move: 'submit', input: { value: promptDirection },
    })).state
    const live = (yield* startFixtureSession(journal, directed)).state
    // The host sent the plan through the engine's staffing checker, and the new staff took the
    // roles the plan gives it. The page can no longer create staff; it shows the drafted plan.
    const project = yield* readOpenProject(journal)
    const waiting = [...project.proposals.values()].findLast(({ phase, subject }) =>
      phase._tag === 'WaitingForOwner' && subject.value._tag === 'Staffing' &&
      subject.value.staff.has('staff:rani'))
    expect(waiting).toBeDefined()
    if (waiting?.subject.value._tag !== 'Staffing') throw new Error('Not a staffing proposal')
    expect(Result.isSuccess(validateStaffing(project, waiting.subject.value, 'submit'))).toBe(true)
    expect(waiting.subject.value.staff.get('staff:rani')?.roles).toEqual([writer.key, checker.key])
    Bun.spawnSync(['git', 'init', '-q', dirname(dirname(path))])
    Bun.spawnSync(['git', '-C', dirname(dirname(path)), 'config', 'user.name', owner.name])
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#onboarding', server.url).href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(live.read)))
      yield* Effect.promise(() => page.getByRole('heading', { name: '1. Directions', exact: true }).waitFor())
      yield* Effect.promise(() => page.getByRole('button', { name: 'Draft roles', exact: true }).click())
      yield* Effect.promise(() => page.getByRole('heading', { name: '2. Roles', exact: true }).waitFor())
      yield* Effect.promise(() => page.getByRole('button', { name: 'Draft staff', exact: true }).click())
      yield* Effect.promise(() => page.getByRole('heading', { name: '3. Staff', exact: true }).waitFor())
      const staffStep = page.locator('.staff-step')
      const cards = staffStep.locator('.sgrid article')
      yield* Effect.promise(() => cards.first().waitFor())
      expect(yield* Effect.promise(() => cards.count())).toBe(2)
      // The host is first; the new staff is shown with its checks and no edit control.
      const hostCard = cards.first()
      yield* Effect.promise(() => hostCard.getByRole('heading', { name: 'Worker', exact: true }).waitFor())
      yield* Effect.promise(() => hostCard.getByText('Host', { exact: true }).waitFor())
      const rani = staffStep.locator('article.scard').filter({ hasText: 'Rani' })
      yield* Effect.promise(() => rani.getByRole('heading', { name: 'Rani', exact: true }).waitFor())
      yield* Effect.promise(() => hostCard.getByText('2 of 5 checks', { exact: true }).waitFor())
      yield* Effect.promise(() => rani.getByText('1 of 5 checks', { exact: true }).waitFor())
      yield* Effect.promise(() => rani.getByText('Starts with', { exact: true }).waitFor())
      yield* Effect.promise(() => rani.getByText('Custom instruction', { exact: true }).waitFor())
      expect(yield* Effect.promise(() => staffStep.getByRole('button').count())).toBe(0)
      expect(yield* Effect.promise(() => staffStep.locator('form, input, select, textarea, button').count())).toBe(0)
      for (const name of ['New staff', 'Remove Staff 1', 'Add subscription', 'Send the staffing for review'])
        expect(yield* Effect.promise(() => page.getByRole('button', { name, exact: true }).count())).toBe(0)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 60_000)
