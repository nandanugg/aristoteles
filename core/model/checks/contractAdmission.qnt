// A Parallel part starts only under the contract that applies now; `applicable` is the guard.
module contractAdmissionCase {
  type Part = First | Second
  type Phase = Sent | Working
  type Version = V1 | V2
  type Owner = ThisParent | OtherParent
  type Partition = P1 | P2
  type Refusal = Missing | WrongParent | Stale
  type Contract = { version: Version, owner: Owner, partition: Partition }
  type Latest = NoContract | LatestContract(Contract)
  const applicable: bool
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
      if (contract.owner == ThisParent) LatestContract(contract) else best)
  pure def applies(contracts: List[Contract], partition: Partition): bool =
    match latest(contracts) {
      | NoContract => false
      | LatestContract(contract) => contract.partition == partition
    }
  def covers: bool = if (not(applicable)) true else applies(state.contracts, state.partition)
  def refusal: Refusal =
    match latest(state.contracts) {
      | NoContract =>
          if (state.contracts.foldl(true, (none, contract) => none and contract.owner != OtherParent)) Missing
          else WrongParent
      | LatestContract(_) => Stale
    }
  action accept = {
    nondet chosen = Set(V1, V2).oneOf()
    all {
      state.contracts.foldl(true, (fresh, contract) =>
        fresh and (contract.owner != ThisParent or contract.version != chosen)),
      state.phase.get(First) == Sent or state.phase.get(Second) == Sent,
      state' = { ...state, contracts: state.contracts.append(
        { version: chosen, owner: ThisParent, partition: state.partition }) },
    }
  }
  action acceptElsewhere = all {
    state.contracts.foldl(true, (none, contract) => none and contract.owner != OtherParent),
    state' = { ...state, contracts: state.contracts.append(
      { version: V1, owner: OtherParent, partition: state.partition }) },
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
  // Every running part runs under the contract that still applies.
  val Safety = (state.phase.get(First) == Working or state.phase.get(Second) == Working)
    implies applies(state.contracts, state.partition)
  val Success = state.phase.get(First) == Working and state.phase.get(Second) == Working and
    applies(state.contracts, state.partition)
  val Fault = state.attempted == Set(First, Second) and
    Set(Missing, WrongParent, Stale).subseteq(state.refused)
}
module contractAdmission {
  import contractAdmissionCase(applicable = true).* from "./contractAdmission"
}
module contractAdmissionMutant {
  import contractAdmissionCase(applicable = false).* from "./contractAdmission"
}
