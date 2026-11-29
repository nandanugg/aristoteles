// Dependent parallel admission under an accepted contract (U12).
//
// One parent owns two parallel parts. `Second` declares a result dependency on
// `First`, so it may start beside `First` only while an accepted promise set for
// *this* parent still applies to the *current* partition. The case bounds one
// parent, that cross-part dependency and two contract versions:
//
//   * acceptance appends a version for this parent or for another parent;
//   * a partition change makes every earlier version stale;
//   * a start is admitted only under the latest accepted contract for this
//     parent when its partition is the current one;
//   * the mutant removes the applicable accepted contract check, so a dependent
//     part starts with no promise set.
//
// `applies` is the guard. The version list keeps the stale-version case honest:
// only the latest accepted version for this parent is consulted, so an older
// accepted set never admits after a replacement or a partition change.
//
// Registered check (dependency failure, concurrency, config changes).
module contractAdmissionCase {
  type Part = First | Second
  type PartPhase = Sent | Working
  type Version = V1 | V2
  type Owner = ThisParent | OtherParent
  type Partition = P1 | P2
  type Refusal = Missing | WrongParent | Stale

  // The mutant drops the applicable accepted contract check.
  const guardApplicable: bool

  type Contract = { version: Version, owner: Owner, partition: Partition }
  type Latest = NoContract | LatestContract(Contract)

  var state: {
    partition: Partition,
    contracts: List[Contract],
    phase: Part -> PartPhase,
    attempted: Set[Part],
    // Second started only under an applicable accepted contract.
    secondBasis: bool,
    refused: Set[Refusal],
  }

  action init = state' = {
    partition: P1,
    contracts: [],
    phase: Map(First -> Sent, Second -> Sent),
    attempted: Set(),
    secondBasis: false,
    refused: Set(),
  }

  pure def latest(contracts: List[Contract]): Latest =
    contracts.foldl(NoContract, (best, contract) =>
      if (contract.owner == ThisParent) LatestContract(contract) else best)

  pure def applies(contracts: List[Contract], partition: Partition): bool =
    match latest(contracts) {
      | NoContract => false
      | LatestContract(contract) => contract.partition == partition
    }

  def covers(part: Part): bool =
    if (part == First) true
    else if (not(guardApplicable)) true
    else applies(state.contracts, state.partition)

  def refusal: Refusal =
    match latest(state.contracts) {
      | NoContract =>
          if (state.contracts.foldl(true, (none, contract) => none and contract.owner != OtherParent)) Missing
          else WrongParent
      | LatestContract(_) => Stale
    }

  // A version keeps its own accepted partition; a replacement does not rewrite
  // an earlier version and a partition change leaves every earlier one stale.
  pure val versions: Set[Version] = Set(V1, V2)
  pure val parts: Set[Part] = Set(First, Second)

  pure def contractOf(version: Version, owner: Owner, partition: Partition): Contract =
    { version: version, owner: owner, partition: partition }

  action accept = {
    nondet chosen = versions.oneOf()
    all {
      state.contracts.foldl(true, (fresh, contract) => fresh and (contract.owner != ThisParent or contract.version != chosen)),
      state.phase.get(First) == Sent or state.phase.get(Second) == Sent,
      state' = { ...state,
        contracts: state.contracts.append(contractOf(chosen, ThisParent, state.partition)) },
    }
  }

  action acceptElsewhere = all {
    state.contracts.foldl(true, (none, contract) => none and contract.owner != OtherParent),
    state' = { ...state,
      contracts: state.contracts.append(contractOf(V1, OtherParent, state.partition)) },
  }

  // Both parts must be back at Sent for a fresh partition; the engine refuses to
  // repartition active work.
  action repartition = all {
    state.partition == P1,
    state.phase.get(First) == Sent,
    state.phase.get(Second) == Sent,
    state' = { ...state, partition: P2 },
  }

  action start = {
    nondet part = parts.oneOf()
    all {
      state.phase.get(part) == Sent,
      if (covers(part))
        state' = { ...state,
          phase: state.phase.set(part, Working),
          attempted: state.attempted.union(Set(part)),
          secondBasis: state.secondBasis or part == Second }
      else state' = { ...state,
        attempted: state.attempted.union(Set(part)),
        refused: state.refused.union(Set(refusal)) }
    }
  }

  action step = any { accept, acceptElsewhere, repartition, start, state' = state }

  // A dependent part runs only when the latest contract for this parent still
  // applies to the current partition.
  val Safety = all {
    state.phase.get(Second) == Working implies state.secondBasis,
    state.secondBasis implies applies(state.contracts, state.partition),
    state.attempted == Set(First) implies state.phase.get(First) == Working or state.refused.size() > 0,
  }

  // Both parts run together under the current accepted promise set.
  val Success =
    state.phase.get(First) == Working and state.phase.get(Second) == Working and
      applies(state.contracts, state.partition)

  // Two starts competed and every wrong promise set was refused: missing,
  // wrong-parent, and stale after the partition changed under an older version.
  val Fault =
    state.attempted == Set(First, Second) and
      Set(Missing, WrongParent, Stale).subseteq(state.refused)
}

module contractAdmission {
  import contractAdmissionCase(guardApplicable = true).* from "./contractAdmission"
}

module contractAdmissionMutant {
  import contractAdmissionCase(guardApplicable = false).* from "./contractAdmission"
}
