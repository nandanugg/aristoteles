import type { Project } from './records.ts'
import type { Version, Picked } from './version.ts'
import { versionKey } from './version.ts'
import type { EventNumber, Name, Of } from './values.ts'

// The shared guidance versions this project follows, keyed by item. The value a pick names
// lives in the fold's History snapshot of the shared store; a pick holds only the reference
// and the local event that adopted it.
export const projectPicks = (project: Project): ReadonlyMap<Of<typeof Name>, Picked> =>
  new Map(project.picks.map((pick) => [versionKey(pick), pick]))

export const pickOf = (project: Project, item: Pick<Version, 'kind' | 'name'>): Picked | undefined =>
  project.picks.find((pick) => pick.kind === item.kind && pick.name === item.name)

// The project follows the version from the local event that adopted it. A later pick of the
// same item replaces the earlier one.
export const withPick = (
  project: Project, version: Version, acceptedIn: Of<typeof EventNumber>,
): Project => ({
  ...project,
  picks: [...project.picks.filter((pick) => pick.kind !== version.kind || pick.name !== version.name),
    { ...version, acceptedIn }],
})
