import type { Project } from './records.ts'
import type { Role } from './staff.ts'
import { RoleKey, type Of, type ProposalKey } from './values.ts'

export const rolesOf = ({ roles }: Project) => [...roles.values()]
export const roleOf = ({ roles }: Project, key: Of<typeof RoleKey>) => roles.get(key)
export const hostRole = ({ roles }: Project) => [...roles.values()].find((role) => role._tag === 'Host')!

// A Role proposal names its role: proposal:writer adds role:writer.
export const roleKeyFor = (proposal: Of<typeof ProposalKey>): Of<typeof RoleKey> =>
  RoleKey.make('role:' + proposal.slice('proposal:'.length))

// What a draft may name: the role's key, kind and name. An accepted role carries more, but
// admission reads only these.
export type AdmittedRole = Pick<Role, 'key' | '_tag' | 'name'>

// The roles an onboarding draft may name: every accepted role, plus each Role proposal that
// is still live. Outside onboarding only accepted roles are admitted. Task paths keep
// `roleOf` strict; this wider read is only for Direction and Staffing drafts.
export const admittedRoles = (project: Project): ReadonlyMap<Of<typeof RoleKey>, AdmittedRole> => {
  const admitted = new Map<Of<typeof RoleKey>, AdmittedRole>(project.roles)
  if (project.phase._tag !== 'Onboarding') return admitted
  for (const proposal of project.proposals.values()) {
    if (proposal.phase._tag === 'Removed' || proposal.subject.value._tag !== 'Role') continue
    const key = roleKeyFor(proposal.key)
    if (!admitted.has(key))
      admitted.set(key, { key, _tag: 'Work', name: proposal.subject.value.name })
  }
  return admitted
}

export const admittedRole = (project: Project, key: Of<typeof RoleKey>): AdmittedRole | undefined =>
  admittedRoles(project).get(key)
