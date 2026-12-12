// Applying a shared guidance version requires that version in the store snapshot.
//
// The shared store is the only source of the value. `requireSnapshot` guards the apply; the
// mutant applies a version the page never read and shows an unchecked guidance value.
module sharedApplyCase {
  const requireSnapshot: bool
  var state: { snapshot: Set[int], applied: Set[int], refused: bool }

  action init = state' = { snapshot: Set(1), applied: Set(), refused: false }
  action read = all { state' = { ...state, snapshot: state.snapshot.union(Set(2)) } }
  action apply = all {
    if (requireSnapshot) state.snapshot.contains(2) else true,
    state' = { ...state, applied: state.applied.union(Set(2)) }
  }
  action applyMissing = all {
    not(state.snapshot.contains(3)),
    if (requireSnapshot) { state' = { ...state, refused: true } } else { state' = { ...state, applied: state.applied.union(Set(3)) } }
  }
  action step = any { read, apply, applyMissing, state' = state }

  val Safety = state.applied.subseteq(state.snapshot)
  val Success = state.applied.contains(2) and state.snapshot.contains(2)
  val Fault = state.refused and state.applied.subseteq(state.snapshot)
}
module sharedApply {
  import sharedApplyCase(requireSnapshot = true).* from "./sharedApply"
}
module sharedApplyMutant {
  import sharedApplyCase(requireSnapshot = false).* from "./sharedApply"
}
