import { Schema } from 'effect'
import type { Project } from './records.ts'
import type { ProposalValue } from './proposal.ts'
import type { Task } from './task.ts'
import { ContractText, EventNumber, ReadPosition, TaskKey, VersionNumber, type Of } from './values.ts'

// The partition and part order a contract was written against. Pinning them
// in the draft makes a replaced partition a stale basis instead of a silent edit.
export const ContractPart = Schema.Struct({
  task: TaskKey, order: Schema.Literals(['Independent', 'Serial', 'Parallel']),
})
export const ContractBasis = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { partition: EventNumber, parts: Schema.Array(ContractPart) }),
])
export type ContractBasis = Of<typeof ContractBasis>

// A contract is the parent's pre-split promise set: what each dependent part
// provides another. Its subject names the owning parent, and the accepted
// proposal version is the contract the parts start under.
export const ContractValue = Schema.TaggedStruct('Contract', {
  promises: Schema.NonEmptyArray(ContractText),
  basis: ContractBasis,
})
export type ContractValue = Of<typeof ContractValue>
export const ContractSubject = Schema.TaggedStruct('Contract', { parent: TaskKey })

export type AcceptedContract = Readonly<{
  number: Of<typeof VersionNumber>
  value: ContractValue
  acceptedIn: Of<typeof EventNumber>
}>

const accepted = (proposal: ProposalValue | undefined): proposal is ContractValue =>
  proposal?._tag === 'Contract'

// The latest accepted contract for this parent. A replacement keeps the earlier
// version addressable, so only the newest accepted one applies.
export const acceptedContract = (project: Project, parent: Of<typeof TaskKey>): AcceptedContract | undefined => {
  let found: AcceptedContract | undefined
  for (const proposal of project.proposals.values()) {
    if (proposal.subject._tag !== 'Contract' || proposal.subject.parent !== parent) continue
    if (proposal.phase._tag !== 'Accepted' || !accepted(proposal.phase.version.value)) continue
    const { number, value, acceptedIn } = proposal.phase.version
    if (!found || acceptedIn > found.acceptedIn) found = { number, value, acceptedIn }
  }
  return found
}

// The exact partition and part order the writer saw.
export const partitionBasis = (parent: Task): ContractBasis => parent.work._tag === 'Parent'
  ? {
    _tag: 'Present', partition: parent.work.acceptedIn,
    parts: parent.work.partition.parts.map(({ task, order }) => ({ task, order: order._tag })),
  }
  : { _tag: 'None' }

const sameBasis = Schema.toEquivalence(ContractBasis)
export const basisMatches = (left: ContractBasis, right: ContractBasis): 'Same' | 'Changed' =>
  sameBasis(left, right) ? 'Same' : 'Changed'

// Pin the writer's promised basis at the draft or submission that first names it.
// An explicit basis that no longer matches the current partition is stale.
export const pinnedValue = (parent: Task, value: ContractValue): ContractValue | undefined => {
  const current = partitionBasis(parent)
  if (current._tag !== 'Present') return undefined
  if (value.basis._tag === 'None') return { ...value, basis: current }
  return sameBasis(value.basis, current) ? value : undefined
}

// A Parallel part starts under the latest accepted contract for its parent whose
// pinned basis is still the current partition and no replacement is being
// reviewed. Which promises bind which part is read from that contract.
export const applicableContract = (
  project: Project, parent: Task, read: Of<typeof ReadPosition>,
): AcceptedContract | undefined => {
  if (parent.work._tag !== 'Parent') return undefined
  const contract = acceptedContract(project, parent.key)
  if (!contract || contract.acceptedIn > read) return undefined
  const basis = partitionBasis(parent)
  if (basis._tag !== 'Present' || contract.value.basis._tag !== 'Present' ||
      !sameBasis(contract.value.basis, basis)) return undefined
  const pending = [...project.proposals.values()].some(({ subject, phase, changedIn }) =>
    subject._tag === 'Contract' && subject.parent === parent.key && changedIn > contract.acceptedIn &&
    (phase._tag === 'Drafting' || phase._tag === 'Reviewing' || phase._tag === 'WaitingForOwner'))
  return pending ? undefined : contract
}

export const brokenPromise = (contract: AcceptedContract | undefined, text: string) =>
  contract?.value.promises.find((promise) => promise === text)
