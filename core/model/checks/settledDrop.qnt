// A Serial Finished successor waits while its predecessor is Working, missing, or dropped
// without a finding: a started task's drop states what it found, so the drop settles the
// attempt and only then may the successor start. The settlement lives in the journal, so
// an engine restart re-reads it either way.
//
// `settledBeforeStart` is the readiness guard. The mutant deletes the settlement check and
// the successor starts on a dropped predecessor before its finding settles it.
//
// Registered check (dependency failure, partial execution).
module settledDropCase {
  const settledBeforeStart: bool
  type Phase = Working | Dropped
  type Found = None | Finished | NotStarted | Partly

  var state: {
    phase: Phase, present: bool, found: Found, settled: bool, partial: bool,
    restarted: bool, successor: bool
  }

  action init = state' = {
    phase: Working, present: true, found: None, settled: false, partial: false,
    restarted: false, successor: false
  }
  // A drop may land without its finding (a partial execution); only the finding settles
  // the attempt on those facts.
  action drop = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    all {
      state.phase == Working, state.present, not(state.successor),
      state' = { ...state, phase: Dropped, found: found, settled: found != None,
        partial: found == None }
    }
  }
  // A late settlement writes the finding the drop still owes.
  action settle = all { state.phase == Dropped, state.present, not(state.settled),
    state' = { ...state, found: Finished, settled: true } }
  // The predecessor's record is no longer in the map: the successor still waits.
  action vanish = all { state.present, not(state.successor),
    state' = { ...state, present: false } }
  // An engine restart re-reads the drop and its finding from the journal.
  action restart = all { state.phase == Dropped, state.present, not(state.successor),
    state' = { ...state, restarted: true } }
  // The successor starts only on a present, dropped predecessor whose finding settled it.
  action start = all {
    state.present, state.phase == Dropped, not(state.successor),
    (state.settled or not(settledBeforeStart)),
    state' = { ...state, successor: true }
  }
  action step = any { drop, settle, vanish, restart, start, state' = state }

  // A started successor's predecessor is present, dropped and settled.
  val Safety = not(state.successor) or (state.present and state.phase == Dropped and state.settled)
  // A settled drop survives the restart and its successor starts.
  val Success = not(state.partial) and state.restarted and state.successor and state.settled
  // An unsettled drop waits, then settles, then its successor starts after the restart.
  val Fault = state.partial and state.settled and state.restarted and state.successor
}
module settledDrop {
  import settledDropCase(settledBeforeStart = true).* from "./settledDrop"
}
module settledDropMutant {
  import settledDropCase(settledBeforeStart = false).* from "./settledDrop"
}
