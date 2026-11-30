// A parent can be dropped by its sender only when every current direct part is terminal.
//
// A later part's scope is not the sender's to abandon while work is still open. The
// `dropTerminal` guard refuses a drop over an unresolved part; dropping it closes the
// parent and leaves the open part behind. Another actor is refused outright.
module parentDropCase {
  const dropTerminal: bool
  type Scenario = Mixed | Unresolved | AllDone
  type Actor = Sender | Other
  type Parent = Waiting | Collected | ParentDropped
  var state: { scenario: Scenario, parent: Parent, refused: bool }

  pure def terminal(scenario: Scenario): bool = scenario != Unresolved

  action init = {
    nondet scenario = Set(Mixed, Unresolved, AllDone).oneOf()
    state' = { scenario: scenario, parent: if (terminal(scenario)) Collected else Waiting, refused: false }
  }
  action drop = {
    nondet actor = Set(Sender, Other).oneOf()
    all { state.parent != ParentDropped,
      state' = if (actor == Sender and (terminal(state.scenario) or not(dropTerminal)))
          { ...state, parent: ParentDropped }
        else { ...state, refused: true } }
  }
  action step = any { drop, state' = state }

  val Safety = all {
    state.parent != ParentDropped or terminal(state.scenario),
    state.parent == Collected implies terminal(state.scenario),
  }
  val Success = state.scenario == Mixed and state.parent == ParentDropped
  val Fault = state.scenario == Unresolved and state.refused
  val OtherSender = state.scenario != Unresolved and state.refused and state.parent == Collected
}
module parentDrop { import parentDropCase(dropTerminal = true).* from "./parentDrop" }
module parentDropMutant { import parentDropCase(dropTerminal = false).* from "./parentDrop" }
