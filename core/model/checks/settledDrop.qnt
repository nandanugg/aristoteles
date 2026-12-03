// A working task's drop asks the staff to stop; the staff's confirmation carries what the
// attempt found. A session that ends before that confirmation drops the task with no finding,
// so the drop stays unsettled and a Serial Finished successor waits. The reading lives in the
// journal, so an engine restart re-reads it either way.
//
// `settledBeforeStart` is the readiness guard. The mutant deletes the settlement check and
// the successor starts on an unsettled dropped predecessor.
//
// Registered check (dependency failure, partial execution).
module settledDropCase {
  const settledBeforeStart: bool
  type Phase = Working | Requested | Dropped
  type Found = None | Finished | NotStarted | Partly

  var state: { phase: Phase, found: Found, settled: bool, restarted: bool, successor: bool }

  action init = state' = {
    phase: Working, found: None, settled: false, restarted: false, successor: false
  }
  // The sender asks the working staff to stop. No finding is known yet.
  action drop = all {
    state.phase == Working,
    state' = { ...state, phase: Requested }
  }
  // The staff confirms the stop with what the attempt left; that settles it.
  action stop = {
    nondet found = Set(Finished, NotStarted, Partly).oneOf()
    all { state.phase == Requested,
      state' = { ...state, phase: Dropped, found: found, settled: true } }
  }
  // The session ends before the staff confirms: the drop carries no finding (B13).
  action end = all {
    state.phase == Requested,
    state' = { ...state, phase: Dropped, found: None, settled: false }
  }
  // An engine restart re-reads the drop and its finding from the journal.
  action restart = all { state.phase == Dropped, not(state.successor),
    state' = { ...state, restarted: true } }
  // The successor starts only on a dropped predecessor whose finding settled it.
  action start = all {
    state.phase == Dropped, not(state.successor),
    (state.settled or not(settledBeforeStart)),
    state' = { ...state, successor: true }
  }
  action step = any { drop, stop, end, restart, start, state' = state }

  // A started successor's predecessor is dropped and settled.
  val Safety = not(state.successor) or (state.phase == Dropped and state.settled)
  // A confirmed stop survives the restart and its successor starts.
  val Success = state.settled and state.restarted and state.successor
  // A session-end drop stays unsettled after the restart; its successor still waits.
  val Fault = not(state.settled) and state.found == None and state.restarted
}
module settledDrop {
  import settledDropCase(settledBeforeStart = true).* from "./settledDrop"
}
module settledDropMutant {
  import settledDropCase(settledBeforeStart = false).* from "./settledDrop"
}
