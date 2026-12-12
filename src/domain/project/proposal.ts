import { Schema } from 'effect'
import { Question } from './question.ts'
import { ContractPin, ContractSubject, ContractValue } from './contract.ts'
import { Direction } from './direction.ts'
import { Risk } from './lines.ts'
import { ReviewFacts, reviewing } from './review.ts'
import { Responsibility, StaffingPlan } from './staff.ts'
import { Version, versionKey } from './version.ts'
import {
  EventNumber, FileContents, HostWait, Name, ProposalKey, RetryLimit, RoleKey, QuestionKey, Rationale, recordsByKey,
  RetryCount, StoredActor, TaskKey, VersionNumber, type Of,
} from './values.ts'
import { projectGuidance, projectPicks } from './project-maps.ts'
import type { Project } from './records.ts'

export const staffing = Schema.TaggedStruct('Staffing', StaffingPlan.fields)
export const roleProposal = Schema.TaggedStruct('Role', { name: Name, ...Responsibility.fields })
// A settings change is project-wide; each staff's model and launch stay in the staffing plan.
export const settings = Schema.TaggedStruct('Settings', { retryLimit: RetryLimit, hostWait: HostWait })
export type Settings = Of<typeof settings>
const responsibility = Schema.TaggedStruct('Responsibility', { ...Responsibility.fields, role: RoleKey })
// A project proposal changes one of the project's own values; a contract proposal
// carries promises and belongs to one parent task.
export const ProjectProposal = Schema.Union([
  Direction,
  staffing,
  responsibility,
  roleProposal,
  settings,
])
export type ProjectProposal = Of<typeof ProjectProposal>
// A pick is the owner's onboarding choice of shared guidance items; it names versions only,
// and copies no value. It is a proposal value, never a Fix value.
export const Pick = Schema.TaggedStruct('Pick', { picked: Schema.NonEmptyArray(Version) })
export type Pick = Of<typeof Pick>
export const ProposalValue = Schema.Union([...ProjectProposal.members, ContractValue, Pick])
export type ProposalValue = Of<typeof ProposalValue>

// An accepted proposal's version is its acceptance number and instant plus the value it was
// accepted with. That value lives once, on the subject; the version reads it from there.
// This is the proposal's own accepted value, not the reference-only guidance Version.
export const acceptedVersion = (proposal: Proposal): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: ProposalValue
}> | undefined =>
  proposal.phase._tag === 'Accepted'
    ? { number: proposal.phase.number, acceptedIn: proposal.phase.acceptedIn, value: proposal.subject.value }
    : undefined

// The guidance item a proposal changes, or no item for a contract or a pick.
export const proposalItem = (proposal: Proposal): { readonly kind: Version['kind']; readonly name: Version['name'] } | undefined => {
  const value = proposal.subject.value
  switch (value._tag) {
    case 'Direction': return { kind: 'Direction', name: value.name }
    case 'Role': return { kind: 'Role', name: Name.make('role:' + proposal.key.slice('proposal:'.length)) }
    case 'Responsibility': return { kind: 'Responsibility', name: Name.make(String(value.role)) }
    case 'Staffing': return { kind: 'Staffing', name: Name.make('staffing') }
    case 'Settings': return { kind: 'Settings', name: Name.make('settings') }
    default: return undefined
  }
}

// The reference a proposal's acceptance writes into its project's picks. A Pick carries its
// own list; a contract never enters the shared guidance store.
export const proposalVersion = (proposal: Proposal): Version | undefined => {
  const item = proposalItem(proposal)
  return item && proposal.phase._tag === 'Accepted'
    ? { ...item, number: proposal.phase.number } : undefined
}

// The project's current settings version. None is the built-in default: one retry and a ten
// minute host wait. An accepted Settings proposal is the only place a version is stored.
export const DEFAULT_RETRY_LIMIT = RetryLimit.make(1)
export const DEFAULT_HOST_WAIT = HostWait.make(10)
export const settingsVersion = (project: Project): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: Settings
}> | undefined => {
  let latest: ReturnType<typeof settingsVersion>
  for (const proposal of project.proposals.values()) {
    const version = acceptedVersion(proposal)
    if (version?.value._tag !== 'Settings') continue
    if (!latest || version.acceptedIn > latest.acceptedIn) latest = { ...version, value: version.value }
  }
  const picked = projectPicks(project).get(versionKey({ kind: 'Settings', name: Name.make('settings') }))
  const shared = picked && projectGuidance(project).get(versionKey(picked))
  if (picked && shared?._tag === 'Settings' &&
      (!latest || picked.number > latest.number)) return { number: picked.number, acceptedIn: project.changedIn, value: shared }
  return latest
}
export const settingsOf = (project: Project): Settings => {
  const version = settingsVersion(project)
  return version?.value ?? { _tag: 'Settings', retryLimit: DEFAULT_RETRY_LIMIT, hostWait: DEFAULT_HOST_WAIT }
}

const encodeProposalValue = Schema.encodeSync(ProposalValue)
export const proposalText = (value: ProposalValue): Of<typeof FileContents> =>
  FileContents.make(JSON.stringify(encodeProposalValue(value), null, 2))

// A Role proposal names its role: proposal:writer adds role:writer.
// The accepted version a proposal is based on, or None for the first proposal of its kind.
export const ProposalBasis = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Version', { version: Version }),
  ContractPin.members[1],
])
export type ProposalBasis = Of<typeof ProposalBasis>

// What a proposal is about, without the value: the project’s onboarding, the task it
// fixes, or the parent its contract belongs to.
export const OnboardingKind = Schema.TaggedStruct('Onboarding', {})
export const FixKind = Schema.TaggedStruct('Fix', { task: TaskKey })
export const ProposalSubjectKind = Schema.Union([OnboardingKind, FixKind, ContractSubject])
export type ProposalSubjectKind = Of<typeof ProposalSubjectKind>

// A stored subject carries its value. Each arm allows only its own value kind, so the
// subject and value cannot be paired wrongly.
export const OnboardingSubject = Schema.TaggedStruct('Onboarding', { value: Schema.Union([ProjectProposal, Pick]) })
export const FixSubject = Schema.TaggedStruct('Fix', { task: TaskKey, value: ProjectProposal, risk: Risk })
export const ContractProposalSubject = Schema.TaggedStruct('Contract', { parent: TaskKey, value: ContractValue })
export const ProposalSubject = Schema.Union([OnboardingSubject, FixSubject, ContractProposalSubject])
export type ProposalSubject = Of<typeof ProposalSubject>

// The review brief is the draft plus the judgement when a Fix carries one: a reviewer must
// see the risk and its reason before it decides whether the judgement fits.
export const proposalReviewText = (subject: ProposalSubject): Of<typeof FileContents> => {
  const draft = proposalText(subject.value)
  if (subject._tag !== 'Fix') return draft
  const judgement = subject.risk._tag === 'Risky'
    ? `Judgement: Risky\nWhy: ${subject.risk.why}`
    : 'Judgement: Direct'
  return FileContents.make(draft + '\n\n' + judgement)
}

export const proposalSubjectWithValue = (
  subject: Of<typeof OnboardingKind> | Of<typeof ContractSubject>, value: ProposalValue,
): Of<typeof OnboardingSubject> | Of<typeof ContractProposalSubject> | undefined => {
  if (subject._tag === 'Contract') return value._tag === 'Contract' ? { ...subject, value } : undefined
  if (value._tag === 'Contract') return undefined
  return { ...subject, value: value as Of<typeof OnboardingSubject>['value'] }
}

// A proposal input pairs a subject kind with a value of its allowed kind. A Fix always pairs
// with a project proposal; its risk is set where that subject is built.
export const ProposalPairs = Schema.makeFilter(
  ({ subject, value }: { readonly subject: ProposalSubjectKind; readonly value: ProposalValue }) =>
    subject._tag === 'Fix'
      ? value._tag !== 'Contract' && value._tag !== 'Pick'
      : proposalSubjectWithValue(subject, value) !== undefined,
)

export const Proposal = Schema.Struct({
  key: ProposalKey, subject: ProposalSubject, questions: recordsByKey(Question, QuestionKey), basis: ProposalBasis,
  proposer: StoredActor, retryCount: RetryCount,
  phase: Schema.Union([
    Schema.TaggedStruct('Drafting', { feedback: Schema.Union([
      Schema.TaggedStruct('None', {}),
      Schema.TaggedStruct('Review', { facts: ReviewFacts }),
      Schema.TaggedStruct('Owner', { why: Rationale }),
    ]) }),
    reviewing({}),
    Schema.TaggedStruct('WaitingForOwner', { queuedIn: EventNumber, review: Schema.Union([
      Schema.TaggedStruct('None', {}),
      Schema.TaggedStruct('Reviewed', { facts: ReviewFacts }),
      // A Direct fix whose acceptance was refused reaches the owner with the refusal reason.
      Schema.TaggedStruct('Refused', { why: Rationale }),
    ]) }),
    // The accepted number and instant; the accepted value stays on the subject.
    Schema.TaggedStruct('Accepted', { number: VersionNumber, acceptedIn: EventNumber }),
    Schema.TaggedStruct('Removed', {}),
  ]),
  changedIn: EventNumber,
})
export type Proposal = Of<typeof Proposal>

// Every accepted version the journal still holds. A current configuration value is derived as
// the latest accepted version of its kind; no accepted version is copied onto the project.
export const acceptedVersions = (project: Project): readonly NonNullable<ReturnType<typeof acceptedVersion>>[] =>
  [...project.proposals.values()].flatMap((proposal) => {
    const version = acceptedVersion(proposal)
    return version ? [version] : []
  })

// The accepted Directions still in force: a direction a later version supersedes is not.
// A version is superseded when the same item has a newer accepted version or pick.
export const acceptedDirections = (project: Project) => {
  const accepted = [...project.proposals.values()].flatMap(({ phase, subject }) =>
    phase._tag === 'Accepted' && subject.value._tag === 'Direction'
      ? [{ number: phase.number, acceptedIn: phase.acceptedIn, value: subject.value }] : [],
  )
  const local = accepted.filter(({ number, value }) => {
    const pick = projectPicks(project).get(versionKey({ kind: 'Direction', name: value.name }))
    return !pick || pick.number <= number
  })
  const shared = [...projectPicks(project).values()].flatMap((version) => {
    if (version.kind !== 'Direction') return []
    const value = projectGuidance(project).get(versionKey(version))
    return value?._tag === 'Direction' && !local.some(({ value: held }) => held.name === version.name)
      ? [{ number: version.number, acceptedIn: project.changedIn, value }] : []
  })
  return [...local, ...shared]
}
