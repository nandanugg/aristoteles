// A Parallel part starts only under the contract that applies now. The start gate is the
// shared `admission`; `applicable` is the mechanism guard that enforces it, and the mutant
// deletes that guard. `latest`/`currentContract` select which accepted contract is current
// (owner, version, partition); they do not decide whether a part may start.
module contractAdmissionCase {
  const applicable: bool
  import derivation(
    settlesFound = true, settlesRetained = true, requestedOwesNone = false,
    resultNeedsDone = true, queueBlocks = true).* from "../lines"
  type Part = First | Second
  type Phase = Sent | Working
  type Version = V1 | V2
  type Writer = ThisWriter | OtherWriter
  type Partition = P1 | P2
  type Refusal = Missing | WrongParent | Stale
  type Contract = { version: Version, owner: Writer, partition: Partition }
  type Latest = NoContract | LatestContract(Contract)
  var state: {
    partition: Partition, contracts: List[Contract], phase: Part -> Phase,
    attempted: Set[Part], refused: Set[Refusal],
  }
  action init = state' = {
    partition: P1, contracts: [], phase: Map(First -> Sent, Second -> Sent),
    attempted: Set(), refused: Set(),
  }
  pure def latest(contracts: List[Contract]): Latest =
    contracts.foldl(NoContract, (best, contract) =>
      if (contract.owner == ThisWriter) LatestContract(contract) else best)
  // Which accepted contract pins the current partition: the contract-selection fact the
  // shared admission reads as its `contract` input.
  pure def currentContract(contracts: List[Contract], partition: Partition): bool =
    match latest(contracts) {
      | NoContract => false
      | LatestContract(contract) => contract.partition == partition
    }
  pure def facts: Facts = { ...baseFacts, phase: DSent, parent: SplitParent,
    order: Parallel, contract: currentContract(state.contracts, state.partition) }
  // The shared admission owns the Ready/Contract answer; `applicable` is only the guard.
  def covers: bool = if (not(applicable)) true else admission(facts) == AReady
  def refusal: Refusal =
    match latest(state.contracts) {
      | NoContract =>
          if (state.contracts.foldl(true, (none, contract) => none and contract.owner != OtherWriter)) Missing
          else WrongParent
      | LatestContract(_) => Stale
    }
  action accept = {
    nondet chosen = Set(V1, V2).oneOf()
    all {
      state.contracts.foldl(true, (fresh, contract) =>
        fresh and (contract.owner != ThisWriter or contract.version != chosen)),
      state.phase.get(First) == Sent or state.phase.get(Second) == Sent,
      state' = { ...state, contracts: state.contracts.append(
        { version: chosen, owner: ThisWriter, partition: state.partition }) },
    }
  }
  action acceptElsewhere = all {
    state.contracts.foldl(true, (none, contract) => none and contract.owner != OtherWriter),
    state' = { ...state, contracts: state.contracts.append(
      { version: V1, owner: OtherWriter, partition: state.partition }) },
  }
  action repartition = all {
    state.partition == P1, state.phase.get(First) == Sent, state.phase.get(Second) == Sent,
    state' = { ...state, partition: P2 },
  }
  action start = {
    nondet part = Set(First, Second).oneOf()
    all {
      state.phase.get(part) == Sent,
      if (covers)
        state' = { ...state, phase: state.phase.set(part, Working),
          attempted: state.attempted.union(Set(part)) }
      else state' = { ...state, attempted: state.attempted.union(Set(part)),
        refused: state.refused.union(Set(refusal)) }
    }
  }
  action step = any { accept, acceptElsewhere, repartition, start, state' = state }
  // Every running part passes the shared admission gate.
  val Safety = (state.phase.get(First) == Working or state.phase.get(Second) == Working)
    implies admission(facts) == AReady
  val Success = state.phase.get(First) == Working and state.phase.get(Second) == Working and
    admission(facts) == AReady
  val Fault = state.attempted == Set(First, Second) and
    Set(Missing, WrongParent, Stale).subseteq(state.refused)
}
module contractAdmission {
  import contractAdmissionCase(applicable = true).* from "./contractAdmission"
}
module contractAdmissionMutant {
  import contractAdmissionCase(applicable = false).* from "./contractAdmission"
}
