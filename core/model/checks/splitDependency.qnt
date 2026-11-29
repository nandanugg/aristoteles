module splitDependencyCase {
  type Part = Sent | Working | Done
  // The ruled engine accepts a partition by meaning. The mutant demands a stage spine.
  const requiresCoverage: bool
  var state: {
    basis: int, first: Part, second: Part,
    staleRefused: bool, refusedMeaning: bool
  }
  action init = state' = { basis: 0, first: Sent, second: Sent,
    staleRefused: false, refusedMeaning: false }
  action partition(opening: bool): bool = {
    nondet read = Set(0, 1).oneOf()
    all {
      opening == (state.basis == 0), state.basis < 2, state.first == Sent, state.second == Sent,
      state' = if (read != state.basis) { ...state, staleRefused: true }
        else if (not(requiresCoverage)) { ...state, basis: state.basis + 1 }
        else { ...state, refusedMeaning: true }
    }
  }
  action open = partition(true)
  action split = partition(false)
  action startFirst = all {
    state.basis > 0, state.first == Sent, state' = { ...state, first: Working }
  }
  action finishFirst = all {
    state.first == Working, state' = { ...state, first: Done }
  }
  action startSecond = all {
    state.basis > 0, state.first == Done, state.second == Sent,
    state' = { ...state, second: Working }
  }
  action step = any { open, split, startFirst, finishFirst, startSecond, state' = state }
  val Safety = all {
    not(state.refusedMeaning),
    state.second == Working implies state.first == Done
  }
  val Success = state.basis == 2 and state.second == Working
  val Fault = state.basis == 0 and state.staleRefused
}
module splitDependency {
  import splitDependencyCase(requiresCoverage = false).* from "./splitDependency"
}
module splitDependencyMutant {
  import splitDependencyCase(requiresCoverage = true).* from "./splitDependency"
}
