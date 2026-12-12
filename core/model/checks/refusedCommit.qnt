// A refused journal commit leaves no Committed shared row.
//
// The store row is Pending while the journal transaction runs. `commitOnlyOnAccept` is the
// guard: a refusal deletes the row; the mutant marks it Committed anyway.
module refusedCommitCase {
  const commitOnlyOnAccept: bool
  var state: { reserved: bool, committed: bool, refused: bool }

  action init = state' = { reserved: false, committed: false, refused: false }
  action reserve = all {
    not(state.reserved), not(state.committed), not(state.refused),
    state' = { ...state, reserved: true }
  }
  action journalAccepts = all {
    state.reserved, not(state.committed),
    state' = { ...state, reserved: false, committed: true }
  }
  action journalRefuses = all {
    state.reserved, not(state.committed),
    if (commitOnlyOnAccept) state' = { ...state, reserved: false, refused: true }
    else state' = { ...state, reserved: false, refused: true, committed: true }
  }
  action step = any { reserve, journalAccepts, journalRefuses, state' = state }

  val Safety = state.refused implies not(state.committed)
  val Success = state.committed and not(state.refused)
  val Fault = state.refused and not(state.committed)
}
module refusedCommit {
  import refusedCommitCase(commitOnlyOnAccept = true).* from "./refusedCommit"
}
module refusedCommitMutant {
  import refusedCommitCase(commitOnlyOnAccept = false).* from "./refusedCommit"
}
