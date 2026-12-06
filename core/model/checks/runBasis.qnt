// A run is a root task whose facts include `basis`; its change set names the items by facts.
// A changed item gets one fresh part even when its facts match the basis item: the item's state
// changed, not its identity. An unchanged item is carried from the basis run's Done result with
// no task, and the parent review sees both. One item may never be both carried and fresh in the
// same run. An empty change set carries every item and the parent collects them at once.
// `checkPartition` is the one guard the mutant drops: without it an item is accepted as carried
// and fresh. The carried-item guard, the duplicate guard and the early-collection guard each
// have their own deterministic refusal path.
module runBasisCase {
  const checkPartition: bool
  type Basis = Missing | Present
  type Carry = NotCarried | Carried
  var state: {
    basis: Basis, basisDone: int -> bool, changeSet: Set[int], items: Set[int],
    parts: int -> int, tasks: Set[int], carried: int -> Carry, review: Set[int],
    refused: Set[int], round: int,
  }
  action init = state' = {
    basis: Present, basisDone: Map(1 -> true, 2 -> true, 3 -> true),
    changeSet: Set(1), items: Set(1, 2),
    parts: Map(1 -> 0, 2 -> 0), tasks: Set(),
    carried: Map(1 -> NotCarried, 2 -> NotCarried, 3 -> NotCarried),
    review: Set(), refused: Set(), round: 0,
  }
  // A changed item in the change set gets exactly one generated part and its own task.
  action generate = all {
    state.changeSet.contains(1),
    state.parts.get(1) == 0,
    state' = { ...state, parts: state.parts.set(1, 1), tasks: state.tasks.union(Set(1)) },
  }
  // A second fresh part for the same item is refused on its own path.
  action duplicatePart = all {
    state.parts.get(1) == 1,
    not(state.refused.contains(6)),
    state' = { ...state, refused: state.refused.union(Set(6)) },
  }
  // The unchanged item is carried from the basis run's Done result, with no task and no part.
  action carry = all {
    not(state.changeSet.contains(2)),
    state.basis == Present,
    state.basisDone.get(2),
    state.carried.get(2) == NotCarried,
    state.parts.get(2) == 0,
    state' = { ...state, carried: state.carried.set(2, Carried) },
  }
  // A fresh part for item 2 is allowed when the item is not carried: its state changed even
  // though its facts are the same as the basis item's.
  action changeWithoutCarry = all {
    state.round == 0,
    state.carried.get(2) == NotCarried,
    state.parts.get(2) == 0,
    state' = { ...state, parts: state.parts.set(2, 1), tasks: state.tasks.union(Set(2)) },
  }
  // The same item both carried and fresh is refused while the partition guard is on; the
  // mutant accepts it as one item with two entries, and Safety then fails.
  action refuseCarryAndChange = all {
    checkPartition,
    state.carried.get(2) == Carried,
    state.parts.get(2) == 0,
    not(state.refused.contains(8)),
    state' = { ...state, refused: state.refused.union(Set(8)) },
  }
  action acceptCarryAndChange = all {
    not(checkPartition),
    state.carried.get(2) == Carried,
    state.parts.get(2) == 0,
    state' = { ...state, parts: state.parts.set(2, 1), tasks: state.tasks.union(Set(2)) },
  }
  action dropBasis = all {
    state.carried.get(3) == NotCarried,
    state' = { ...state, basis: Missing },
  }
  action markBasisNotDone = all {
    state.carried.get(3) == NotCarried,
    state' = { ...state, basisDone: state.basisDone.set(3, false) },
  }
  action carryWithoutBasis = all {
    state.basis == Missing,
    not(state.refused.contains(3)),
    state' = { ...state, refused: state.refused.union(Set(3)) },
  }
  action carryNotDone = all {
    state.basis == Present,
    not(state.basisDone.get(3)),
    state.carried.get(3) == NotCarried,
    not(state.refused.contains(5)),
    state' = { ...state, refused: state.refused.union(Set(5)) },
  }
  // The parent review collects the generated part and the carried result together.
  action collect = all {
    state.basis == Present,
    state.parts.get(1) == 1,
    or(state.carried.get(2) == Carried, state.parts.get(2) == 1),
    state.review == Set(),
    state' = { ...state, review: state.items },
  }
  // Collecting before the changed part and the carried result are both ready is out of order.
  action collectEarly = all {
    not(state.refused.contains(7)),
    state.review == Set(),
    not(all { state.basis == Present, state.parts.get(1) == 1,
      or(state.carried.get(2) == Carried, state.parts.get(2) == 1) }),
    state' = { ...state, refused: state.refused.union(Set(7)) },
  }
  // L4a: after the first change set is collected, a second run has an empty change set.
  // Every item is carried, no task is opened, and the parent collects them at once.
  action nextRound = all {
    state.round == 0,
    state.review == state.items,
    state.basis == Present,
    state' = { ...state, changeSet: Set(),
      carried: Map(1 -> NotCarried, 2 -> NotCarried, 3 -> NotCarried),
      parts: Map(1 -> 0, 2 -> 0), tasks: Set(), review: Set(), round: 1 },
  }
  action carryAll = all {
    state.round == 1,
    state.basis == Present,
    state.basisDone.get(1),
    state.basisDone.get(2),
    state.carried.get(1) == NotCarried,
    state.carried.get(2) == NotCarried,
    state' = { ...state, carried: state.carried.set(1, Carried).set(2, Carried) },
  }
  action collectAll = all {
    state.round == 1,
    state.carried.get(1) == Carried,
    state.carried.get(2) == Carried,
    state.parts.get(1) == 0,
    state.parts.get(2) == 0,
    state.review == Set(),
    state' = { ...state, review: state.items },
  }
  action step = any {
    generate, duplicatePart, carry, changeWithoutCarry, refuseCarryAndChange,
    acceptCarryAndChange, dropBasis, markBasisNotDone, carryWithoutBasis, carryNotDone,
    collect, collectEarly, nextRound, carryAll, collectAll,
    state' = state,
  }
  // Every item has at most one part; one item is never carried and fresh together; a carried
  // item only resolves to a Done basis result; the review names known items; the empty round
  // opens no task and collects only carried items.
  val Safety = all {
    state.parts.get(1) <= 1,
    state.parts.get(2) <= 1,
    not(state.carried.get(2) == Carried and state.parts.get(2) == 1),
    state.tasks.subseteq(state.items),
    (state.carried.get(1) == Carried) implies state.basisDone.get(1),
    (state.carried.get(2) == Carried) implies state.basisDone.get(2),
    (state.carried.get(3) == Carried) implies state.basisDone.get(3),
    state.review.subseteq(state.items),
    (state.round == 1) implies state.tasks == Set(),
    (state.round == 1 and state.review == state.items) implies
      (state.carried.get(1) == Carried and state.carried.get(2) == Carried),
  }
  // One part for the changed item, the unchanged item carried, and both in the review.
  val Success = all {
    state.basis == Present,
    state.parts.get(1) == 1,
    state.carried.get(2) == Carried,
    state.tasks.subseteq(Set(1, 2)),
    state.review == state.items,
  }
  // The duplicate, the carried-plus-fresh item, the missing basis, the non-Done carry and the
  // early collection were each refused on their own path.
  val Fault = Set(3, 5, 6, 7, 8).subseteq(state.refused)
}
module runBasis {
  import runBasisCase(checkPartition = true).* from "./runBasis"
}
module runBasisMutant {
  import runBasisCase(checkPartition = false).* from "./runBasis"
}
