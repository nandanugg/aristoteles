import { Schema } from 'effect'
import { Question } from './question.ts'
import { ContractSubject, ContractValue } from './contract.ts'
import { Direction } from './direction.ts'
import { ReviewFacts, reviewing } from './review.ts'
import { Responsibility, StaffingPlan } from './staff.ts'
import { versionOf, type Version } from './version.ts'
import {
  EventNumber, FileContents, HostWait, Name, ProposalKey, RetryLimit, RoleKey, QuestionKey, Rationale, recordsByKey,
  RetryCount, StoredActor, TaskKey, type Of,
} from './values.ts'
import type { Project } from './records.ts'

export const staffing = Schema.TaggedStruct('Staffing', StaffingPlan.fields)
export const roleProposal = Schema.TaggedStruct('Role', { name: Name, ...Responsibility.fields })
// A settings change is project-wide; each staff's model and launch stay in the staffing plan.
export const settings = Schema.TaggedStruct('Settings', { retryLimit: RetryLimit, hostWait: HostWait })
export type Settings = Of<typeof settings>
export const ProposalValue = Schema.Union([
  Direction,
  staffing,
  Schema.TaggedStruct('Responsibility', { ...Responsibility.fields, role: RoleKey }),
  roleProposal,
  ContractValue,
  settings,
])
export type ProposalValue = Of<typeof ProposalValue>

// The project's current settings version. None is the built-in default: one retry and a ten
// minute host wait. An accepted Settings proposal is the only place a version is stored.
export const DEFAULT_RETRY_LIMIT = RetryLimit.make(1)
export const DEFAULT_HOST_WAIT = HostWait.make(10)
export const settingsVersion = (project: Project): Version<ProposalValue> | undefined => {
  let latest: Version<ProposalValue> | undefined
  for (const proposal of project.proposals.values()) {
    if (proposal.phase._tag !== 'Accepted' || proposal.phase.version.value._tag !== 'Settings') continue
    if (!latest || proposal.phase.version.acceptedIn > latest.acceptedIn) latest = proposal.phase.version
  }
  return latest
}
export const settingsOf = (project: Project): Settings => {
  const version = settingsVersion(project)
  return version?.value._tag === 'Settings' ? version.value
    : { _tag: 'Settings', retryLimit: DEFAULT_RETRY_LIMIT, hostWait: DEFAULT_HOST_WAIT }
}

const encodeProposalValue = Schema.encodeSync(ProposalValue)
export const proposalText = (value: ProposalValue): Of<typeof FileContents> =>
  FileContents.make(JSON.stringify(encodeProposalValue(value), null, 2))

// A Role proposal names its role: proposal:writer adds role:writer.
export const roleKeyFor = (proposal: Of<typeof ProposalKey>): Of<typeof RoleKey> =>
  RoleKey.make('role:' + proposal.slice('proposal:'.length))

export const ProposalSubject = Schema.Union([
  Schema.TaggedStruct('Onboarding', {}),
  Schema.TaggedStruct('Fix', { task: TaskKey }),
  ContractSubject,
])

const proposalOf = <S extends Schema.Top>(value: S) => Schema.Struct({
  key: ProposalKey, value, questions: recordsByKey(Question, QuestionKey), basis: Schema.Union([Schema.TaggedStruct('None', {}), Schema.TaggedStruct('Version', { version: versionOf(ProposalValue) })]),
  proposer: StoredActor, retryCount: RetryCount,
  subject: ProposalSubject,
  phase: Schema.Union([
    Schema.TaggedStruct('Drafting', { feedback: Schema.Union([
      Schema.TaggedStruct('None', {}),
      Schema.TaggedStruct('Review', { facts: ReviewFacts }),
      Schema.TaggedStruct('Owner', { why: Rationale }),
    ]) }),
    reviewing({}),
    Schema.TaggedStruct('WaitingForOwner', { queuedIn: EventNumber, facts: ReviewFacts }),
    Schema.TaggedStruct('Accepted', { version: versionOf(value) }),
    Schema.TaggedStruct('Removed', {}),
  ]),
  changedIn: EventNumber,
})

export const Proposal = proposalOf(ProposalValue)
export type Proposal<T extends ProposalValue = ProposalValue> = Of<ReturnType<typeof proposalOf<Schema.Schema<T>>>>

// Every accepted version the journal still holds. A current configuration value is derived as
// the latest accepted version of its kind; no accepted version is copied onto the project.
export const acceptedVersions = (project: Project): readonly Version<ProposalValue>[] =>
  [...project.proposals.values()].flatMap(({ phase }) => phase._tag === 'Accepted' ? [phase.version] : [])
