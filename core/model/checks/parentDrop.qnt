// A parent can be dropped by its sender only when every current direct part is terminal.
//
// A later part's scope is not the sender's to abandon while work is still open. The
// `dropTerminal` guard refuses a drop over an Open part; dropping it closes the parent
// and leaves the Open part behind. Another actor is refused outright.
module parentDropCase {
  const dropTerminal: bool
  type Scenario = Mixed | Unresolved | AllDone
  type Actor = Sender | Other
  type Parent = Split | ParentDropped
  var state: { scenario: Scenario, parent: Parent, refused: bool }

  pure def terminal(scenario: Scenario): bool = scenario != Unresolved

  action init = {
    nondet scenario = Set(Mixed, Unresolved, AllDone).oneOf()
    state' = { scenario: scenario, parent: Split, refused: false }
  }
  action drop = {
    nondet actor = Set(Sender, Other).oneOf()
    all { state.parent == Split,
      state' = if (actor == Sender and (terminal(state.scenario) or not(dropTerminal)))
          { ...state, parent: ParentDropped }
        else { ...state, refused: true } }
  }
  action step = any { drop, state' = state }

  val Safety = state.parent != ParentDropped or terminal(state.scenario)
  val Success = state.scenario == Mixed and state.parent == ParentDropped
  val Fault = state.scenario == Unresolved and state.refused
  val OtherSender = state.refused and state.parent == Split
}
module parentDrop { import parentDropCase(dropTerminal = true).* from "./parentDrop" }
module parentDropMutant { import parentDropCase(dropTerminal = false).* from "./parentDrop" }
