// A parent collects the exact results of its current Done parts.
//
// The first part of a replaced partition supplies no result for the new one, and a
// Dropped part supplies none at all. `currentResults` is the guard that the supplied
// basis equals the current parts' results. Dropping it lets an old or dropped reference
// stand in for current work.
module parentResultCase {
  const currentResults: bool
  type Scenario = Mixed | AllDone | Replacement
  type Slot = First | Second | NewFirst | NewSecond
  type Ref = { task: Slot, doneIn: Slot }
  type Parent = Split | Reviewing(List[Ref]) | ParentDone(List[Ref])
  type Request = Current | Prior | DroppedPart | Empty
  type Refusal = Stale | Missing
  var state: { scenario: Scenario, prior: Set[Slot], parent: Parent, refused: Set[Refusal] }

  pure def results(scenario: Scenario): List[Ref] = match scenario {
    | Mixed => [{ task: First, doneIn: First }]
    | AllDone => [{ task: First, doneIn: First }, { task: Second, doneIn: Second }]
    | Replacement => [{ task: NewFirst, doneIn: NewFirst }, { task: NewSecond, doneIn: NewSecond }]
  }
  pure val earlier: List[Ref] = [{ task: First, doneIn: First }, { task: Second, doneIn: Second }]

  action init = {
    nondet scenario = Set(Mixed, AllDone).oneOf()
    state' = { scenario: scenario, prior: Set(), parent: Split, refused: Set() }
  }
  action replace = all {
    state.scenario == AllDone, state.parent == Split,
    state' = { ...state, scenario: Replacement, prior: Set(First, Second) }
  }
  action collect = {
    nondet request = Set(Current, Prior, DroppedPart, Empty).oneOf()
    val current = results(state.scenario)
    val supplied = match request {
      | Current => current
      | Prior => earlier
      | DroppedPart => [{ task: Second, doneIn: Second }]
      | Empty => []
    }
    all { state.parent == Split,
      state' = if (supplied.length() == 0)
          { ...state, refused: state.refused.union(Set(Missing)) }
        else if (currentResults and supplied != current)
          { ...state, refused: state.refused.union(Set(Stale)) }
        else { ...state, parent: Reviewing(supplied) } }
  }
  action judge = match state.parent {
    | Reviewing(basis) => state' = { ...state, parent: ParentDone(basis) }
    | _ => all { false, state' = state }
  }
  action step = any { replace, collect, judge, state' = state }

  val Safety = all {
    (state.scenario == Replacement) == (state.prior == Set(First, Second)),
    match state.parent {
    | Split => true
    | Reviewing(basis) => basis == results(state.scenario)
    | ParentDone(basis) => basis == results(state.scenario)
    }
  }
  val Success = state.scenario == Replacement and state.parent == ParentDone(results(Replacement))
  val Fault = state.scenario == Replacement and state.refused.contains(Stale) and
    state.prior == Set(First, Second)
  val DroppedResult = state.scenario == Mixed and state.refused.contains(Stale)
  val OpenCollected = state.refused.contains(Missing)
}
module parentResult { import parentResultCase(currentResults = true).* from "./parentResult" }
module parentResultMutant { import parentResultCase(currentResults = false).* from "./parentResult" }
