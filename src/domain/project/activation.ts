import { hostRole } from './roles.ts'
import { Schema } from 'effect'
import type { ProposalValue } from './proposal.ts'
import { latestGuidanceItems } from './version.ts'
import type { Project } from './records.ts'
import { latestSession, staffOf } from './staff.ts'
import { EventNumber, FilePath, Name, Rationale, VersionNumber, type Of } from './values.ts'

const FileHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(Schema.brand('FileHash'))
export const ApprovedFile = Schema.Struct({
  path: FilePath, hash: FileHash, before: Schema.Literals(['Marked', 'Unmarked']),
})
export type ApprovedFile = Of<typeof ApprovedFile>
export const ApprovedFiles = Schema.Array(ApprovedFile).check(
  Schema.makeFilter((files) => new Set(files.map(({ path }) => path)).size === files.length),
)
// The owner approves the files the host marks and the artifact set a task may write. The
// approved proposal versions are derived from the proposals accepted before that instant.
export const ApprovedArtifacts = Schema.Array(Name).check(
  Schema.makeFilter((artifacts) => new Set(artifacts).size === artifacts.length),
)
export type ApprovedArtifacts = Of<typeof ApprovedArtifacts>
const approved = { approvedIn: EventNumber, files: ApprovedFiles, artifacts: ApprovedArtifacts }
export const ProjectPhase = Schema.Union([
  Schema.TaggedStruct('Onboarding', {}),
  Schema.TaggedStruct('Activating', approved),
  Schema.TaggedStruct('RollingBack', { ...approved, why: Rationale }),
  Schema.TaggedStruct('Active', { ...approved }),
  Schema.TaggedStruct('Started', { ...approved, startedIn: EventNumber }),
])
export type ProjectPhase = Of<typeof ProjectPhase>

// The approved set: the latest Direction and Staffing items in the folder's guidance snapshot.
// Every project follows every item, so there is no per-project pick list.
const approvedAt = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>, _by?: Of<typeof EventNumber>,
): readonly [ApprovedVersion, ...ApprovedVersion[]] | null => {
  const versions = [
    ...latestGuidanceItems(guidance, 'Direction'),
    ...latestGuidanceItems(guidance, 'Staffing'),
  ].filter(({ value }) => value._tag === 'Direction' || value._tag === 'Staffing')
    .map(({ number, value }) => ({ number, acceptedIn: project.changedIn, value }))
  if (!versions.some(({ value }) => value._tag === 'Direction') ||
      !versions.some(({ value }) => value._tag === 'Staffing')) return null
  const [first, ...rest] = versions
  return first ? [first, ...rest] : null
}

type ApprovedVersion = Readonly<{
  number: Of<typeof VersionNumber>
  acceptedIn: Of<typeof EventNumber>
  value: ProposalValue
}>

// With no instant, this is the activation gate: every open proposal must be accepted and the
// folder's snapshot holds a Direction and Staffing. The approved set is the latest versions.
export const approvedProposals = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
  by?: Of<typeof EventNumber>,
): readonly [ApprovedVersion, ...ApprovedVersion[]] | null => {
  if (by !== undefined) return approvedAt(project, guidance, by)
  const proposals = [...project.proposals.values()]
  if (proposals.some(({ phase }) => phase._tag !== 'Accepted' && phase._tag !== 'Removed')) return null
  return approvedAt(project, guidance, EventNumber.make(Number(project.read) + 1))
}

// The host session is the host staff's latest session after activation. Onboarding keeps this
// read undefined; the relay of the owner's words before activation is judged by the act gate.
export const hostSession = (project: Project) => {
  if (project.phase._tag === 'Onboarding') return undefined
  const staff = staffOf(project, hostRole(project).key)
  return staff && latestSession(project, staff)
}

export const boundHostSession = (project: Project) => {
  const session = hostSession(project)
  return (project.phase._tag === 'Active' || project.phase._tag === 'Started') && session?._tag === 'Live'
    ? session : undefined
}

export const hostReplacement = (project: Project) => {
  const session = hostSession(project)
  return session?._tag === 'Starting' ? session : { _tag: 'None' } as const
}
