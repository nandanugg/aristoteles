// A change is accepted only when its basis is the store's latest version.
//
// Two projects changing one item: the second proposal carries the old basis and is refused.
// `sameLatest` is the guard; the mutant accepts the stale basis and overwrites the latest.
module sharedBasisStaleCase {
  const sameLatest: bool
  var state: { latest: int, basis: int, accepted: bool, refused: bool }

  action init = state' = { latest: 1, basis: 1, accepted: false, refused: false }
  action change = all {
    state.latest == 1, state.basis == 1,
    state' = { ...state, latest: 2, accepted: true }
  }
  action stale = all {
    state.latest == 2, state.basis == 1,
    if (sameLatest) { state' = { ...state, refused: true } }
    else { state' = { ...state, latest: 3, accepted: true } }
  }
  action step = any { change, stale, state' = state }

  val Safety = state.accepted implies (state.latest == state.basis or state.latest == state.basis + 1)
  val Success = state.accepted and state.latest == 2
  val Fault = state.refused and state.accepted
}
module sharedBasisStale {
  import sharedBasisStaleCase(sameLatest = true).* from "./sharedBasisStale"
}
module sharedBasisStaleMutant {
  import sharedBasisStaleCase(sameLatest = false).* from "./sharedBasisStale"
}
