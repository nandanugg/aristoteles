import { expect, test } from 'bun:test'
import { Effect, Schema } from 'effect'
import { readOpenProject } from '../../actions/staff-session.ts'
import { rolesOf, Subscription } from '../../schema/project.ts'
import { acceptStaffing } from '../../../src/store/proposal.probe.ts'
import { create, open, subscription, withJournal } from '../../../src/store/project.probe.ts'
import { initialStaffing, maker } from '../../../src/store/staff-session.probe.ts'
import { staffingRows, subscriptionsInUse, subscriptionsOf } from './staff-rows.ts'

const spare = Schema.decodeUnknownSync(Subscription)({
  ...subscription, key: 'subscription:spare', account: 'spare',
})

test('every role once, with the plan’s whole subscription list and only the used one in use',
  () => withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    yield* create(journal, [maker])
    const opened = yield* readOpenProject(journal)
    const plan = initialStaffing()
    const withSpare = {
      staff: plan.staff,
      subscriptions: new Map([...plan.subscriptions, [spare.key, spare] as const]),
    }
    const project = yield* acceptStaffing(journal, opened, withSpare)

    const rows = staffingRows(project)
    expect(rows.map(({ role }) => role.key)).toEqual(rolesOf(project).map(({ key }) => key))
    expect(new Set(rows.map(({ role }) => role.key)).size).toBe(rolesOf(project).length)
    expect(rows.filter((row) => row._tag === 'Staffed').length).toBe(3)
    // A staffed row carries its subscription's recorded estimate; the fixture records none.
    expect(rows.flatMap((row) => row._tag === 'Staffed' ? [row.estimate._tag] : []))
      .toEqual(['NoEstimate', 'NoEstimate', 'NoEstimate'])

    expect(subscriptionsOf(project).map(({ key }) => String(key))).toEqual(['subscription:local', 'subscription:spare'])
    expect(subscriptionsInUse(project).map(({ key }) => String(key))).toEqual(['subscription:local'])
  })))))
