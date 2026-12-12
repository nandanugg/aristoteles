import { hostRole } from './roles.ts'
import { Schema } from 'effect'
import { acceptedVersion, acceptedVersions } from './proposal.ts'
import { versionKey } from './version.ts'
import { projectGuidance, projectPicks } from './project-maps.ts'
import type { Project } from './records.ts'
import { aiStaffOf, latestSession } from './staff.ts'
import { EventNumber, FilePath, Name, Rationale, type Of } from './values.ts'

const FileHash = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)).pipe(Schema.brand('FileHash'))
export const ApprovedFile = Schema.Struct({
  path: FilePath, hash: FileHash, before: Schema.Literals(['Marked', 'Unmarked']),
})
export type ApprovedFile = Of<typeof ApprovedFile>
export const ApprovedFiles = Schema.NonEmptyArray(ApprovedFile).check(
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
  Schema.TaggedStruct('Active', { ...approved, work: Schema.TaggedStruct('NotStarted', {}) }),
  Schema.TaggedStruct('Started', { ...approved, work: Schema.TaggedStruct('Started', { startedIn: EventNumber }) }),
])
export type ProjectPhase = Of<typeof ProjectPhase>

// The accepted set as it stood at an instant. A proposal opened later is not part of that
// history, so an Active page keeps its approved list when the next draft appears.
const approvedAt = (
  project: Project, by: Of<typeof EventNumber>,
): readonly [NonNullable<ReturnType<typeof acceptedVersion>>, ...NonNullable<ReturnType<typeof acceptedVersion>>[]] | null => {
  // A pick is one choice the owner made during onboarding; its picked versions are part
  // of the approved set from the moment they are picked, so activation compares the same
  // set before and after its own apply events.
  const shared = [...projectPicks(project).values()].flatMap((version) => {
    const value = projectGuidance(project).get(versionKey(version))
    return value && (version.kind === 'Direction' || version.kind === 'Staffing')
      ? [{ number: version.number, acceptedIn: EventNumber.make(1), value }] : []
  })
  const local = acceptedVersions(project).filter(({ acceptedIn }) => acceptedIn < by)
  const localItems = new Set(local.flatMap(({ value }) => value._tag === 'Direction'
    ? [versionKey({ kind: 'Direction', name: value.name })]
    : value._tag === 'Staffing' ? [versionKey({ kind: 'Staffing', name: Name.make('staffing') })] : []))
  const versions = [...local, ...shared.filter((_, index) =>
    !localItems.has(versionKey([...projectPicks(project).values()].filter((version) =>
      version.kind === 'Direction' || version.kind === 'Staffing')[index]!))) ]
    .sort((left, right) => Number(left.acceptedIn) - Number(right.acceptedIn))
  if (!versions.some(({ value }) => value._tag === 'Direction') ||
      !versions.some(({ value }) => value._tag === 'Staffing')) return null
  const [first, ...rest] = versions
  return first ? [first, ...rest] : null
}

// With no instant, this is the activation gate: every open proposal must be accepted and the
// set is the accepted versions the current read can see. With an instant, it is the historical
// approved set and later proposals are ignored.
export const approvedProposals = (
  project: Project, by?: Of<typeof EventNumber>,
): readonly [NonNullable<ReturnType<typeof acceptedVersion>>, ...NonNullable<ReturnType<typeof acceptedVersion>>[]] | null => {
  if (by !== undefined) return approvedAt(project, by)
  const proposals = [...project.proposals.values()]
  if (proposals.some(({ phase }) => phase._tag !== 'Accepted' && phase._tag !== 'Removed')) return null
  return approvedAt(project, EventNumber.make(Number(project.read) + 1))
}

// The host session is the host staff's latest session after activation. Onboarding keeps this
// read undefined; the relay of the owner's words before activation is judged by the act gate.
export const hostSession = (project: Project) => {
  if (project.phase._tag === 'Onboarding') return undefined
  const staff = aiStaffOf(project, hostRole(project).key)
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
