// A project picks only guidance versions its owner accepted.
//
// The host proposes picks; a draft or removed Pick must not reach the project's picks.
// `onlyAccepted` is the guard; the mutant folds a draft pick into the live set.
module pickDerivationCase {
  const onlyAccepted: bool
  var state: { accepted: Set[int], picked: Set[int], refused: bool }

  action init = state' = { accepted: Set(), picked: Set(), refused: false }
  action accept = all {
    state.picked.subseteq(state.accepted),
    state' = { ...state, accepted: state.accepted.union(Set(1)), picked: state.picked.union(Set(1)) }
  }
  // The one derivation: only accepted Picks update picks.
  action derive = all {
    not(onlyAccepted),
    state' = { ...state, picked: state.picked.union(Set(3)), refused: true }
  }
  action reject = all { state' = { ...state, refused: true } }
  action step = any { accept, derive, reject, state' = state }

  val Safety = state.picked.subseteq(state.accepted)
  val Success = state.accepted.contains(1) and state.picked.contains(1)
  val Fault = state.refused and state.picked.subseteq(state.accepted)
}
module pickDerivation {
  import pickDerivationCase(onlyAccepted = true).* from "./pickDerivation"
}
module pickDerivationMutant {
  import pickDerivationCase(onlyAccepted = false).* from "./pickDerivation"
}
