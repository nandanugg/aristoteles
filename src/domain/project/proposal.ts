import { Schema } from 'effect'
import { Question } from './question.ts'
import { ContractPin, ContractSubject, ContractValue } from './contract.ts'
import { Direction } from './direction.ts'
import { Risk } from './lines.ts'
import { ReviewFindings, reviewing } from './review.ts'
import { Responsibility, StaffingPlan, adoptedInOfProject } from './staff.ts'
import { Version, latestGuidance, latestGuidanceItems } from './version.ts'
import {
  Address, EventNumber, FileContents, HostWait, Name, ProposalKey, RetryLimit, RoleKey, QuestionKey, Rationale, recordsByKey,
  RetryCount, StoredActor, TaskKey, VersionNumber, type Of,
} from './values.ts'
import type { Project } from './records.ts'

export const staffing = Schema.TaggedStruct('Staffing', StaffingPlan.fields)
export const RoleChange = Schema.Union([
  Schema.TaggedStruct('Added', { name: Name, icon: Address.Web, ...Responsibility.fields }),
  Schema.TaggedStruct('Edited', { role: RoleKey, icon: Address.Web, ...Responsibility.fields }),
  Schema.TaggedStruct('Removed', { role: RoleKey, why: Rationale }),
])
export type RoleChange = Of<typeof RoleChange>
export const roleProposal = Schema.TaggedStruct('Role', { change: RoleChange })
// A settings change is project-wide; each staff's model and launch stay in the staffing plan.
export const settings = Schema.TaggedStruct('Settings', { retryLimit: RetryLimit, hostWait: HostWait })
export type Settings = Of<typeof settings>
// A project proposal changes one of the project's own values; a contract proposal
// carries promises and belongs to one parent task.
export const ProjectProposal = Schema.Union([
  Direction,
  staffing,
  roleProposal,
  settings,
])
export type ProjectProposal = Of<typeof ProjectProposal>
export const ProposalValue = Schema.Union([...ProjectProposal.members, ContractValue])
export type ProposalValue = Of<typeof ProposalValue>

// An accepted proposal's version is its acceptance number and instant plus the value it was
// accepted with. That value lives once, on the subject; the version reads it from there.
// This is the proposal's own accepted value, not the reference-only guidance Version: only
// the accept event being folded and Contract/Fix values may read it. Guidance in force
// (Direction, Role, Staffing, Settings) is read from History.guidance.
export const acceptedVersion = (proposal: Proposal): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: ProposalValue
}> | undefined =>
  proposal.phase._tag === 'Accepted'
    ? { number: proposal.phase.number, acceptedIn: proposal.phase.acceptedIn, value: proposal.subject.value }
    : undefined

// The guidance item a proposal changes, or no item for a contract.
export const proposalItem = (proposal: Proposal): { readonly kind: Version['kind']; readonly name: Version['name'] } | undefined => {
  const value = proposal.subject.value
  switch (value._tag) {
    case 'Direction': return { kind: 'Direction', name: value.name }
    case 'Role': {
      // One item per role: adding names role:<proposal>, editing or removing is that role's next version.
      switch (value.change._tag) {
        case 'Added': return { kind: 'Role', name: Name.make('role:' + proposal.key.slice('proposal:'.length)) }
        case 'Edited':
        case 'Removed': return { kind: 'Role', name: Name.make(String(value.change.role)) }
        default: { const never: never = value.change; return never }
      }
    }
    case 'Staffing': return { kind: 'Staffing', name: Name.make('staffing') }
    case 'Settings': return { kind: 'Settings', name: Name.make('settings') }
    case 'Contract': return undefined
    default: { const never: never = value; return never }
  }
}

// The reference a proposal's acceptance writes into the shared guidance store. A contract
// never enters it.
export const proposalVersion = (proposal: Proposal): Version | undefined => {
  const item = proposalItem(proposal)
  return item && proposal.phase._tag === 'Accepted'
    ? { ...item, number: proposal.phase.number } : undefined
}

// The project's current settings version. None is the built-in default: one retry and a ten
// minute host wait. An accepted Settings proposal is the only place a version is stored.
export const DEFAULT_RETRY_LIMIT = RetryLimit.make(1)
export const DEFAULT_HOST_WAIT = HostWait.make(10)
export const settingsVersion = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Readonly<{
  number: Of<typeof VersionNumber>; acceptedIn: Of<typeof EventNumber>; value: Settings
}> | undefined => {
  const latest = latestGuidance(guidance, 'Settings', Name.make('settings'))
  if (latest?.value._tag !== 'Settings') return undefined
  const accepted = [...project.proposals.values()].find((proposal) =>
    proposal.phase._tag === 'Accepted' && proposal.phase.number === latest.number &&
    proposal.subject.value._tag === 'Settings')
  const adopted = adoptedInOfProject(project, 'Settings', Name.make('settings'))
  const acceptedIn = adopted ?? (accepted?.phase._tag === 'Accepted' ? accepted.phase.acceptedIn : project.openedIn)
  return { number: latest.number, acceptedIn, value: latest.value }
}
export const settingsOf = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
): Settings => {
  const version = settingsVersion(project, guidance)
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

// A stored subject carries its value. Each arm allows only its own value kind, so the
// subject and value cannot be paired wrongly.
export const OnboardingSubject = Schema.TaggedStruct('Onboarding', { value: ProjectProposal })
export const FixSubject = Schema.TaggedStruct('Fix', { task: TaskKey, value: ProjectProposal })
export const ContractProposalSubject = Schema.TaggedStruct('Contract', { parent: TaskKey, value: ContractValue })
export const ProposalSubject = Schema.Union([OnboardingSubject, FixSubject, ContractProposalSubject])
export type ProposalSubject = Of<typeof ProposalSubject>

// The review brief is the submitted draft; the fresh reviewer judges its size Minor or Major
// against the built-in change-size criterion.
export const proposalReviewText = (subject: ProposalSubject): Of<typeof FileContents> =>
  proposalText(subject.value)

export const proposalSubjectWithValue = (
  subject: Of<typeof OnboardingKind> | Of<typeof ContractSubject>, value: ProposalValue,
): Of<typeof OnboardingSubject> | Of<typeof ContractProposalSubject> | undefined => {
  if (subject._tag === 'Contract') return value._tag === 'Contract' ? { ...subject, value } : undefined
  if (value._tag === 'Contract') return undefined
  return { ...subject, value: value as Of<typeof OnboardingSubject>['value'] }
}

export const Proposal = Schema.Struct({
  key: ProposalKey, subject: ProposalSubject, questions: recordsByKey(Question, QuestionKey), basis: ProposalBasis,
  proposer: StoredActor, retryCount: RetryCount,
  // The owner sent the proposal back after a Major review judgement, in event `in`. A later
  // review must judge it Major again, never Minor.
  returnedAfterMajor: Schema.Union([
    Schema.TaggedStruct('None', {}),
    Schema.TaggedStruct('Present', { in: EventNumber }),
  ]),
  phase: Schema.Union([
    Schema.TaggedStruct('Drafting', { feedback: Schema.Union([
      Schema.TaggedStruct('None', {}),
      Schema.TaggedStruct('Review', { findings: ReviewFindings, risk: Risk }),
      Schema.TaggedStruct('Owner', { why: Rationale }),
    ]) }),
    reviewing({}),
    Schema.TaggedStruct('WaitingForOwner', { queuedIn: EventNumber, review: Schema.Union([
      Schema.TaggedStruct('None', {}),
      Schema.TaggedStruct('Reviewed', { findings: ReviewFindings, risk: Risk }),
    ]) }),
    // The accepted number and instant; the accepted value stays on the subject.
    Schema.TaggedStruct('Accepted', { number: VersionNumber, acceptedIn: EventNumber }),
    Schema.TaggedStruct('Removed', {}),
  ]),
  changedIn: EventNumber,
})
export type Proposal = Of<typeof Proposal>

// Every accepted Direction in the folder's guidance store, latest version per item. A project
// follows every item; its own accepted Direction proposal supplies the local instant when one
// exists.
export const acceptedDirections = (
  project: Project, guidance: ReadonlyMap<Of<typeof Name>, ProposalValue>,
) => latestGuidanceItems(guidance, 'Direction').flatMap(({ name, number, value }) => {
  if (value._tag !== 'Direction') return []
  const accepted = [...project.proposals.values()].find((proposal) =>
    proposal.phase._tag === 'Accepted' && proposal.subject._tag === 'Onboarding' &&
    proposal.subject.value._tag === 'Direction' && proposal.subject.value.name === name &&
    proposal.phase.number === number)
  const adopted = adoptedInOfProject(project, 'Direction', name)
  const acceptedIn = adopted ?? (accepted?.phase._tag === 'Accepted' ? accepted.phase.acceptedIn : project.openedIn)
  return [{ number, acceptedIn, value }]
})
