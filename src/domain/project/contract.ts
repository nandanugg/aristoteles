import { Schema } from 'effect'
import type { Project } from './records.ts'
import type { Partition } from './task-tree.ts'
import type { Task } from './task.ts'
import { versionOf } from './version.ts'
import { ContractText, EventNumber, ReadPosition, TaskKey, VersionNumber, type Of } from './values.ts'



// The partition a contract was written against, named by the event that accepted it.
// The parts and their order stay on the parent; the basis names that one partition so a
// replaced partition is a stale basis instead of a silent edit.
export const ContractBasis = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { partition: EventNumber }),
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
// A contract pin is task-specific and never in the guidance store: it carries the exact
// accepted contract value and instant the part started under. A proposal's contract basis
// reuses the same Present member, so no contract-version type is introduced.
export const ContractPin = Schema.Union([
  Schema.TaggedStruct('None', {}),
  Schema.TaggedStruct('Present', { version: versionOf(ContractValue) }),
])
export type ContractPin = Of<typeof ContractPin>
// The parent a contract belongs to.
export const ContractSubject = Schema.TaggedStruct('Contract', { parent: TaskKey })

// The accepted contract value and instant stay in the journal; only the contract is
// task-specific, so this is the value-bearing pin shape and not a guidance Version.
export type AcceptedContract = Readonly<{
  number: Of<typeof VersionNumber>
  value: ContractValue
  acceptedIn: Of<typeof EventNumber>
}>

// The latest accepted contract for this parent. A replacement keeps the earlier
// version addressable, so only the newest accepted one applies. The Contract subject
// already carries a ContractValue, so the accepted value is read from it once.
export const acceptedContract = (project: Project, parent: Of<typeof TaskKey>): AcceptedContract | undefined => {
  let found: AcceptedContract | undefined
  for (const proposal of project.proposals.values()) {
    if (proposal.subject._tag !== 'Contract' || proposal.subject.parent !== parent) continue
    if (proposal.phase._tag !== 'Accepted') continue
    const { number, acceptedIn } = proposal.phase
    if (!found || acceptedIn > found.acceptedIn) found = { number, value: proposal.subject.value, acceptedIn }
  }
  return found
}

// The exact partition a contract was written against, resolved from the parent
// that still carries it. An older partition no longer in the project resolves to nothing.
export const basisPartition = (project: Project, basis: ContractBasis): Partition | undefined => {
  if (basis._tag !== 'Present') return undefined
  for (const task of project.tasks.values())
    if (task.work._tag === 'Parent' && task.work.acceptedIn === basis.partition) return task.work.partition
  return undefined
}

export const partitionBasis = (parent: Task): ContractBasis => parent.work._tag === 'Parent'
  ? { _tag: 'Present', partition: parent.work.acceptedIn }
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
// pinned basis is still the current partition. Only an accepted version binds: a
// newer draft or review does not suspend the contract the part may start under.
// Which promises bind which part is read from that contract.
export const applicableContract = (
  project: Project, parent: Task, read: Of<typeof ReadPosition>,
): AcceptedContract | undefined => {
  if (parent.work._tag !== 'Parent') return undefined
  const contract = acceptedContract(project, parent.key)
  if (!contract || contract.acceptedIn > read) return undefined
  const basis = partitionBasis(parent)
  if (basis._tag !== 'Present' || contract.value.basis._tag !== 'Present' ||
      !sameBasis(contract.value.basis, basis)) return undefined
  return contract
}

export const brokenPromise = (contract: AcceptedContract | undefined, text: string) =>
  contract?.value.promises.find((promise) => promise === text)
