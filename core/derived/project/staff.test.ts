import { expect, test } from 'bun:test'
import { Effect, Result, Schema } from 'effect'
import { create, open, role, staff, subscription, withJournal } from '../../../src/store/project.probe.ts'
import { Brief, Staff, StaffingPlan, SubagentCount, capacity, hostRole, roleOf, rolesOf, subagentCapacity, validateStaffing } from '../../schema/project.ts'

const maker = role('maker')

test('a Staff Present subagents shape requires a positive count and roles the staff itself has', () => {
  const valid = Schema.decodeUnknownSync(Staff)({
    ...staff,
    subagents: { _tag: 'Present', count: 2, model: 'child-model', roles: staff.roles },
  })
  expect(valid.subagents).toMatchObject({ _tag: 'Present', count: 2 })
  expect(() => Schema.decodeUnknownSync(Staff)({
    ...staff,
    subagents: { _tag: 'Present', count: 0, model: 'child-model', roles: staff.roles },
  })).toThrow()
  expect(() => Schema.decodeUnknownSync(Staff)({
    ...staff,
    subagents: { _tag: 'Present', count: 1, model: 'child-model', roles: [maker.key] },
  })).toThrow()
  expect(() => Schema.decodeUnknownSync(Staff)({
    ...staff,
    subagents: { _tag: 'Present', count: 1, model: 'child-model', roles: [] },
  })).toThrow()
  expect(() => Schema.decodeUnknownSync(Staff)({
    ...staff,
    subagents: { _tag: 'Present', count: 1, model: 'child-model', roles: [staff.roles[0]!, staff.roles[0]!] },
  })).toThrow()
  const none = Schema.decodeUnknownSync(Staff)({ ...staff, subagents: { _tag: 'None' } })
  expect(none.subagents).toEqual({ _tag: 'None' })
})

test('the Staff schema requires a brief that is None or Present with non-empty text', () => {
  expect(Schema.decodeUnknownSync(Staff)({ ...staff, brief: { _tag: 'None' } }).brief).toEqual({ _tag: 'None' })
  const present = Schema.decodeUnknownSync(Staff)({
    ...staff, brief: { _tag: 'Present', text: 'Keep the house style.' },
  })
  expect(present.brief).toEqual({ _tag: 'Present', text: Brief.make('Keep the house style.') })
  const { brief: _brief, ...missing } = staff
  expect(() => Schema.decodeUnknownSync(Staff)(missing)).toThrow()
  for (const brief of [
    { _tag: 'Present' },
    { _tag: 'Present', text: '' },
    { _tag: 'Present', text: '   ' },
    { _tag: 'Missing' },
    null,
  ])
    expect(() => Schema.decodeUnknownSync(Staff)({ ...staff, brief })).toThrow()
})

test('the Staff schema requires non-empty unique checks', () => {
  expect(staff.checks.length).toBeGreaterThan(0)
  const valid = Schema.decodeUnknownSync(Staff)({ ...staff, checks: [{ _tag: 'Started' }] })
  expect(valid.checks).toEqual([{ _tag: 'Started' }])
  expect(() => Schema.decodeUnknownSync(Staff)({ ...staff, checks: [] })).toThrow()
  expect(() => Schema.decodeUnknownSync(Staff)({
    ...staff,
    checks: [{ _tag: 'Started' }, { _tag: 'Started' }],
  })).toThrow()
})

test('validateStaffing refuses a staff member with no passed checks or duplicate checks', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* create(journal)).state
    const plan = {
      staff: new Map([[staff.key, staff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    } satisfies StaffingPlan
    expect(Result.isSuccess(validateStaffing(project, plan, 'open'))).toBe(true)
    for (const checks of [[], [{ _tag: 'Started' } as const, { _tag: 'Started' } as const]]) {
      const badChecks = {
        ...plan,
        staff: new Map([[staff.key, { ...staff, checks }]]),
      } as unknown as StaffingPlan
      const refused = validateStaffing(project, badChecks, 'open')
      expect(Result.isFailure(refused)).toBe(true)
      if (Result.isFailure(refused)) {
        expect(refused.failure.code).toBe('InvalidInput')
        expect(String(refused.failure.why)).toContain('Every staff member needs passed staff checks.')
      }
    }
  })))), 10_000)

test('validateStaffing refuses subagent roles outside the staff’s own roles', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* create(journal)).state
    const plan = {
      staff: new Map([[staff.key, staff]]),
      subscriptions: new Map([[subscription.key, subscription]]),
    } satisfies StaffingPlan
    expect(Result.isSuccess(validateStaffing(project, plan, 'open'))).toBe(true)
    const outside = {
      ...staff,
      subagents: { _tag: 'Present' as const, count: 1, model: 'child-model', roles: [maker.key] },
    }
    const bad = { ...plan, staff: new Map([[staff.key, outside]]) } as unknown as StaffingPlan
    const refused = validateStaffing(project, bad, 'open')
    expect(Result.isFailure(refused)).toBe(true)
    if (Result.isFailure(refused)) {
      expect(refused.failure.code).toBe('InvalidInput')
      expect(String(refused.failure.why)).toContain('Name only the staff’s own roles for its subagents.')
    }
    for (const invalidRoles of [[], [staff.roles[0]!, staff.roles[0]!]]) {
      const badShape = {
        ...plan,
        staff: new Map([[staff.key, { ...staff,
          subagents: { _tag: 'Present' as const, count: 1, model: 'child-model', roles: invalidRoles } }]]),
      } as unknown as StaffingPlan
      expect(Result.isFailure(validateStaffing(project, badShape, 'open'))).toBe(true)
    }
  })))), 10_000)

test('subagent capacity reports only used subagents against Present count, never freeSubagents', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* create(journal)).state
    const used = subagentCapacity(project, staff)
    expect(used).toEqual({ usedSubagents: SubagentCount.make(0) })
    expect('freeSubagents' in used).toBe(false)
    const all = capacity(project, staff)!
    expect(all).toMatchObject({ usedSubagents: 0, liveSessions: 0 })
    expect('freeSubagents' in all).toBe(false)
    expect(staff.subagents._tag).toBe('Present')
    if (staff.subagents._tag === 'Present') {
      const none = Schema.decodeUnknownSync(Staff)({ ...staff, subagents: { _tag: 'None' } })
      expect(subagentCapacity(project, none)).toEqual({ usedSubagents: SubagentCount.make(0) })
      expect(Number(all.usedSubagents)).toBeLessThan(Number(staff.subagents.count))
    }
  })))), 10_000)

test('Roles holds host and pipeline beside a map of work roles, and lookup finds each once', () =>
  withJournal((path) => Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const journal = yield* open(path)
    const project = (yield* create(journal, [maker])).state
    expect([...project.roles.work.keys()]).toEqual([maker.key])
    expect(rolesOf(project).map(({ key }) => key)).toEqual([project.roles.host.key, project.roles.pipeline.key, maker.key])
    expect(hostRole(project)).toBe(project.roles.host)
    expect(roleOf(project.roles, project.roles.pipeline.key)).toBe(project.roles.pipeline)
    expect(roleOf(project.roles, maker.key)).toEqual({ key: maker.key, name: maker.name, icon: maker.icon })
    expect(roleOf(project.roles, 'role:missing' as typeof maker.key)).toBeUndefined()
  })))), 10_000)
