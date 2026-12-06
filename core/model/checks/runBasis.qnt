// A run is a root task whose facts include `basis`; its change set names the items. A changed
// item gets one generated part, an unchanged item is carried from the basis run's Done result
// with no task, and the parent review sees both. `checkChangeSet` is the one guard the mutant
// drops: without it an unchanged item is accepted as fresh work. The carried-item guard and
// the duplicate guard each have their own deterministic refusal path.
module runBasisCase {
  const checkChangeSet: bool
  type Basis = Missing | Present
  type Carry = NotCarried | Carried
  var state: {
    basis: Basis, basisDone: int -> bool, changeSet: Set[int], items: Set[int],
    parts: int -> int, tasks: Set[int], carried: int -> Carry, review: Set[int],
    refused: Set[int],
  }
  action init = state' = {
    basis: Present, basisDone: Map(1 -> true, 2 -> true),
    changeSet: Set(1), items: Set(1, 2),
    parts: Map(1 -> 0, 2 -> 0), tasks: Set(),
    carried: Map(1 -> NotCarried, 2 -> NotCarried), review: Set(), refused: Set(),
  }
  // A changed item in the change set gets exactly one generated part and its own task.
  action generate = all {
    state.changeSet.contains(1),
    state.parts.get(1) == 0,
    state' = { ...state, parts: state.parts.set(1, 1), tasks: state.tasks.union(Set(1)) },
  }
  // A second part for the same item is refused on its own path.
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
  // A fresh task for the unchanged item is refused while the change-set guard is on; the
  // mutant accepts it as fresh work, and Safety then fails.
  action newTaskForUnchanged = all {
    checkChangeSet,
    not(state.refused.contains(4)),
    state' = { ...state, refused: state.refused.union(Set(4)) },
  }
  action acceptUnchanged = all {
    not(checkChangeSet),
    state.parts.get(2) == 0,
    state' = { ...state, parts: state.parts.set(2, 1), tasks: state.tasks.union(Set(2)) },
  }
  action dropBasis = all {
    state.carried.get(2) == NotCarried,
    state' = { ...state, basis: Missing },
  }
  action markBasisNotDone = all {
    state.carried.get(2) == NotCarried,
    state' = { ...state, basisDone: state.basisDone.set(2, false) },
  }
  action carryWithoutBasis = all {
    state.basis == Missing,
    not(state.refused.contains(3)),
    state' = { ...state, refused: state.refused.union(Set(3)) },
  }
  action carryNotDone = all {
    state.basis == Present,
    not(state.basisDone.get(2)),
    not(state.refused.contains(5)),
    state' = { ...state, refused: state.refused.union(Set(5)) },
  }
  // The parent review collects the generated part and the carried result together.
  action collect = all {
    state.basis == Present,
    state.basisDone.get(2),
    state.parts.get(1) == 1,
    state.carried.get(2) == Carried,
    state.review == Set(),
    state' = { ...state, review: state.items },
  }
  // Collecting before the changed part and the carried result are both ready is out of order.
  action collectEarly = all {
    not(state.refused.contains(7)),
    state.parts.get(1) < 1 or state.carried.get(2) != Carried or state.basis != Present,
    state' = { ...state, refused: state.refused.union(Set(7)) },
  }
  action step = any {
    generate, duplicatePart, carry, newTaskForUnchanged, acceptUnchanged,
    dropBasis, markBasisNotDone, carryWithoutBasis, carryNotDone, collect, collectEarly,
    state' = state,
  }
  // Every changed item has at most one part; no task or part exists for an unchanged item;
  // a carried item only resolves to a Done basis result; the review names known items.
  val Safety = all {
    state.parts.get(1) <= 1,
    state.parts.get(2) == 0,
    state.tasks.subseteq(state.changeSet),
    state.carried.get(1) == NotCarried,
    (state.carried.get(2) == Carried) implies state.basisDone.get(2),
    state.review.subseteq(state.items),
  }
  // One part for the changed item, the unchanged item carried, and both in the review.
  val Success = all {
    state.basis == Present,
    state.parts.get(1) == 1,
    state.tasks == Set(1),
    state.carried.get(2) == Carried,
    state.review == state.items,
  }
  // The duplicate, the new task for the unchanged item, the missing basis, the non-Done carry
  // and the early collection were each refused on their own path.
  val Fault = Set(3, 4, 5, 6, 7).subseteq(state.refused)
}
module runBasis {
  import runBasisCase(checkChangeSet = true).* from "./runBasis"
}
module runBasisMutant {
  import runBasisCase(checkChangeSet = false).* from "./runBasis"
}
