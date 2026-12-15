import type { Project } from './records.ts'
import type { Role } from './staff.ts'
import { RoleKey, type Of, type ProposalKey } from './values.ts'

export const rolesOf = ({ roles }: Project): readonly Role[] => [roles.host, roles.pipeline, ...roles.work.values()]
export const removedRolesOf = ({ roles }: Project): readonly Role[] => [...roles.removed.values()]
// One lookup over the role places: active work, then removed work, then host or pipeline.
export const roleOf = <R extends { readonly key: Of<typeof RoleKey> }>(
  roles: Readonly<{ host: R; pipeline: R; work: ReadonlyMap<Of<typeof RoleKey>, R>; removed?: ReadonlyMap<Of<typeof RoleKey>, R> }>,
  key: Of<typeof RoleKey>,
): R | undefined =>
  roles.work.get(key) ?? roles.removed?.get(key) ??
  (roles.host.key === key ? roles.host : roles.pipeline.key === key ? roles.pipeline : undefined)
export const hostRole = ({ roles }: Project): Role => roles.host

// A Role proposal names its role: proposal:writer adds role:writer.
export const roleKeyFor = (proposal: Of<typeof ProposalKey>): Of<typeof RoleKey> =>
  RoleKey.make('role:' + proposal.slice('proposal:'.length))

// What a draft may name: the role's key and name. An accepted role carries more, but
// admission reads only these.
export type AdmittedRole = Pick<Role, 'key' | 'name'>

export type AdmittedRoles = Readonly<{
  host: AdmittedRole
  pipeline: AdmittedRole
  work: ReadonlyMap<Of<typeof RoleKey>, AdmittedRole>
}>

// The roles an onboarding draft may name: every accepted role, plus each Role proposal that
// is still live. Outside onboarding only accepted roles are admitted. Task paths keep
// `roleOf` strict; this wider read is only for Direction and Staffing drafts.
export const admittedRoles = (project: Project): AdmittedRoles => {
  const work = new Map<Of<typeof RoleKey>, AdmittedRole>(project.roles.work)
  if (project.phase._tag === 'Onboarding') {
    for (const proposal of project.proposals.values()) {
      if (proposal.phase._tag === 'Removed' || proposal.subject.value._tag !== 'Role') continue
      const { change } = proposal.subject.value
      switch (change._tag) {
        case 'Added': {
          const key = roleKeyFor(proposal.key)
          if (!work.has(key) && key !== project.roles.host.key && key !== project.roles.pipeline.key)
            work.set(key, { key, name: change.name })
          break
        }
        case 'Edited':
        case 'Removed':
          break
        default: { const never: never = change; return never }
      }
    }
  }
  return { host: project.roles.host, pipeline: project.roles.pipeline, work }
}

export const admittedRole = (project: Project, key: Of<typeof RoleKey>): AdmittedRole | undefined =>
  roleOf(admittedRoles(project), key)
