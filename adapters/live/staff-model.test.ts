import { expect, test } from 'bun:test'
import { Schema } from 'effect'
import { role, staff } from '../../src/store/project.probe.ts'
import { Staff } from '../../core/schema/project.ts'
import { staffForRole } from './staff-model.ts'

const maker = role('maker')

test('a child working a Present subagent role uses the subagent model, otherwise the staff model', () => {
  const parent = Schema.decodeUnknownSync(Staff)({
    ...staff,
    model: 'parent-model',
    roles: [...staff.roles, maker.key],
    subagents: { _tag: 'Present', count: 1, model: 'child-model', roles: staff.roles },
  })
  expect(String(staffForRole(parent, staff.roles[0]!).model)).toBe('child-model')
  expect(String(staffForRole(parent, maker.key).model)).toBe('parent-model')
  const none = Schema.decodeUnknownSync(Staff)({ ...parent, subagents: { _tag: 'None' } })
  expect(String(staffForRole(none, staff.roles[0]!).model)).toBe('parent-model')
})
