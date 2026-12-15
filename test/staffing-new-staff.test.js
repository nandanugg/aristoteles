// A new staff starts with no roles, takes one from the plan, and the engine's staffing checker
// accepts the sent plan. This is the regression for the old fake `role:new-N` key.
import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { dirname } from 'node:path'
import { readOpenProject } from '../core/actions/staff-session.ts'
import { OpeningRole, Staff, validateStaffing } from '../core/schema/project.ts'
import {
  create, open, owner, staff, startFixtureSession, startTestServer, subscription, withJournal,
} from '../src/store/project.probe.ts'
import { acceptStaffing } from '../src/store/proposal.probe.ts'
import { acceptDirection, promptDirection } from '../src/store/task.probe.ts'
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
    const staffed = yield* acceptStaffing(journal, created.state, plan)
    const directed = yield* acceptDirection(journal, staffed, promptDirection)
    const live = (yield* startFixtureSession(journal, directed)).state
    Bun.spawnSync(['git', 'init', '-q', dirname(dirname(path))])
    Bun.spawnSync(['git', '-C', dirname(dirname(path)), 'config', 'user.name', owner.name])
    const server = yield* Effect.promise(() => startTestServer(path, {}, 0))
    let browser
    try {
      browser = yield* Effect.promise(() => openProjectPage(new URL('#onboarding', server.url).href))
      const page = browser.page
      yield* Effect.promise(() => browser.read(Number(live.read)))
      yield* Effect.promise(() => page.getByRole('tab', { name: 'Staffing', exact: true }).click())
      const staffing = page.getByRole('region', { name: 'Staffing', exact: true })
      yield* Effect.promise(() => staffing.getByRole('button', { name: 'New staff', exact: true }).click())
      yield* Effect.promise(() => staffing.getByLabel('Staff for Writer').selectOption({ label: 'Staff 1' }))
      yield* Effect.promise(() => staffing.getByRole('button', { name: 'Send the staffing for review', exact: true }).click())
      let project = yield* readOpenProject(journal)
      const sent = (current) => [...current.proposals.values()].find(({ subject, phase }) =>
        phase._tag === 'WaitingForOwner' && subject.value._tag === 'Staffing' &&
        [...subject.value.staff.values()].some(({ key }) => key === 'staff:new-1'))
      let proposal = sent(project)
      for (let index = 0; index < 400 && proposal === undefined; index++) {
        yield* Effect.sleep(25)
        project = yield* readOpenProject(journal)
        proposal = sent(project)
      }
      expect(proposal).toBeDefined()
      expect(proposal.phase._tag).toBe('WaitingForOwner')
      if (proposal.subject.value._tag !== 'Staffing') throw new Error('Not a staffing proposal')
      expect(Result.isSuccess(validateStaffing(project, proposal.subject.value, 'submit'))).toBe(true)
    } finally {
      if (browser) yield* Effect.promise(() => browser.close())
      server.stop()
    }
  })))), 60_000)
