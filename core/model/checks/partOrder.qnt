// Serial part order (B3).
//
// A later part names the parts it follows and whether it needs their finished
// state (`Finished`) or their result (`Result`). `Finished` starts once every
// named part is Done or Dropped; `Result` starts only once every named part is
// Done, so a Dropped predecessor blocks it. The guard `resultNeedsDone` is the
// Result rule; the mutant deletes it and a Dropped predecessor admits the part.
//
// Registered check (dependency failure, corruption).
module partOrderCase {
  type Phase = Sent | Working | Done | Dropped
  type Need = Finished | Result

  const resultNeedsDone: bool

  var state: { first: Phase, second: Phase, need: Need, refused: bool }

  action init = state' = { first: Sent, second: Sent, need: Finished, refused: false }

  action choose = {
    nondet need = Set(Finished, Result).oneOf()
    all {
      state.first == Sent, state.second == Sent,
      state' = { ...state, need: need }
    }
  }

  action finish = all { state.first == Sent, state' = { ...state, first: Done } }
  action drop = all { state.first == Sent, state' = { ...state, first: Dropped } }

  pure def ready: bool =
    state.first == Done or
      (state.first == Dropped and (state.need == Finished or not(resultNeedsDone)))

  action start = all {
    state.second == Sent,
    ready,
    state' = { ...state, second: Working }
  }

  // A Result part whose predecessor was Dropped is refused, not started.
  action refuse = all {
    state.second == Sent,
    state.first == Dropped,
    state.need == Result,
    not(ready),
    state' = { ...state, refused: true }
  }

  action step = any { choose, finish, drop, start, refuse, state' = state }

  // Whatever started, its predecessor satisfied the declared need.
  val Safety = state.second == Working implies
    (state.first == Done or (state.first == Dropped and state.need == Finished))
  val Success =
    (state.second == Working and state.first == Done and state.need == Result) or
      (state.second == Working and state.first == Dropped and state.need == Finished)
  val Fault = state.refused and state.second == Sent and state.need == Result
}

module partOrder {
  import partOrderCase(resultNeedsDone = true).* from "./partOrder"
}

module partOrderMutant {
  import partOrderCase(resultNeedsDone = false).* from "./partOrder"
}
