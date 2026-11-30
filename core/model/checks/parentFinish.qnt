// A parent finishes only when every current direct part is Done or Dropped.
//
// `needsTerminal` is the guard that the collection sees a terminal set. Dropping it lets
// an Open part be collected and the parent close over work that is still running.
module parentFinishCase {
  const needsTerminal: bool
  type Scenario = Mixed | Unresolved | AllDone
  type Slot = First | Second
  type Ref = { task: Slot, doneIn: Slot }
  type Parent = Split | Reviewing(List[Ref]) | ParentDone(List[Ref])
  type Request = Current | Stale
  type Judgment = Holds | Breaks
  var state: { scenario: Scenario, parent: Parent, refused: bool, broken: bool }

  pure def results(scenario: Scenario): List[Ref] = match scenario {
    | Mixed => [{ task: First, doneIn: First }]
    | Unresolved => [{ task: First, doneIn: First }]
    | AllDone => [{ task: First, doneIn: First }, { task: Second, doneIn: Second }]
  }
  pure def terminal(scenario: Scenario): bool = scenario != Unresolved

  action init = {
    nondet scenario = Set(Mixed, Unresolved, AllDone).oneOf()
    state' = { scenario: scenario, parent: Split, refused: false, broken: false }
  }
  action collect = {
    nondet request = Set(Current, Stale).oneOf()
    val current = results(state.scenario)
    val supplied = if (request == Current) current else [{ task: Second, doneIn: First }]
    all { state.parent == Split,
      state' = if ((terminal(state.scenario) or not(needsTerminal)) and supplied == current and
          current.length() > 0)
        { ...state, parent: Reviewing(supplied) }
      else { ...state, refused: true } }
  }
  action judge = match state.parent {
    | Reviewing(basis) => {
        nondet outcome = Set(Holds, Breaks).oneOf()
        all { not(state.broken),
          state' = if (outcome == Holds) { ...state, parent: ParentDone(basis) }
            else { ...state, broken: true } }
      }
    | _ => all { false, state' = state }
  }
  action step = any { collect, judge, state' = state }

  val Safety = match state.parent {
    | Split => true
    | Reviewing(basis) => terminal(state.scenario) and basis == results(state.scenario)
    | ParentDone(basis) => terminal(state.scenario) and basis == results(state.scenario) and
        not(state.broken)
  }
  val Success = state.scenario == Mixed and state.parent == ParentDone(results(Mixed))
  val Fault = state.scenario == Unresolved and state.refused
  // A review break keeps the parent in review; only a hold finishes it.
  val ReviewBreak = state.scenario == Mixed and state.broken and state.parent == Reviewing(results(Mixed))
  val AllDoneReviewed = state.scenario == AllDone and state.parent == ParentDone(results(AllDone))
}
module parentFinish { import parentFinishCase(needsTerminal = true).* from "./parentFinish" }
module parentFinishMutant { import parentFinishCase(needsTerminal = false).* from "./parentFinish" }
