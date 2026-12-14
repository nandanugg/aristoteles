import type { Of, RoleKey, Staff } from '../../core/schema/project.ts'

// A child working a role served by the staff's subagents runs on the subagent model.
export const staffForRole = (staff: Staff, role: Of<typeof RoleKey>): Staff =>
  staff.subagents._tag === 'Present' && staff.subagents.roles.includes(role)
    ? { ...staff, model: staff.subagents.model }
    : staff
