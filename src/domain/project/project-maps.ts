import type { ProposalValue } from './proposal.ts'
import type { Version } from './version.ts'
import type { Name } from './values.ts'
import type { Of } from './values.ts'

// The fold's guidance state rides on the projection as two maps. They are not schema fields:
// the work journal and its snapshots carry the events, never a copy of a picked value.
type ProjectMaps = Readonly<{
  picks: ReadonlyMap<Of<typeof Name>, Version>
  guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>
}>
const mapsOf = (project: object): ProjectMaps | undefined =>
  (project as Partial<ProjectMaps>).picks !== undefined ? project as ProjectMaps : undefined
export const projectPicks = (project: object): ReadonlyMap<Of<typeof Name>, Version> =>
  mapsOf(project)?.picks ?? new Map()
export const projectGuidance = (project: object): ReadonlyMap<Of<typeof Name>, ProposalValue> =>
  mapsOf(project)?.guidance ?? new Map()
export const withProjectMaps = <P extends object>(
  project: P, picks: ReadonlyMap<Of<typeof Name>, Version>, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): P => Object.assign({ ...project }, { picks, guidance })
