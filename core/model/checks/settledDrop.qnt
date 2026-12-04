// A working task's drop asks the staff to stop; the staff's confirmation carries what the
// attempt found. A session that ends before that confirmation drops the task with no finding,
// so the drop stays unsettled and a Serial Finished successor waits. The sender's own drop
// then reports the finding and settles it, and the successor starts on those facts. The
// reading lives in the journal, so an engine restart re-reads it either way.
//
// The settlement reading is the shared `ownUnsettled`; `settledBeforeStart` is only the
// start-guard mechanism. The mutant deletes that guard and the successor starts on an
// unsettled dropped predecessor.
//
// Registered check (dependency failure, partial execution).
module settledDropCase {
  const settledBeforeStart: bool
  import derivation(
    settlesFound = true, settlesRetained = true, requestedOwesNone = false,
    resultNeedsDone = true, queueBlocks = true).* from "../lines"
  type Phase = Working | Requested | Dropped
  type Found = None | Finished | NotStarted | Partly

  pure def hasFound(found: Found): bool = found != None
  pure def settledWith(found: Found): bool =
    ownUnsettled({ ...baseFacts, phase: DDropped, own: Attempted(1),
      found: hasFound(found), observed: NoCarry }) == NoAttempt
  pure def settledNow: bool = settledWith(state.found)

  var state: {
    phase: Phase, found: Found, settled: bool, settledAfterEnd: bool,
    restarted: bool, successor: bool,
  }

  action init = state' = {
    phase: Working, found: None, settled: false, settledAfterEnd: false,
    restarted: false, successor: false,
  }
  // The sender asks the working staff to stop. No finding is known yet.
  action requestStop = all {
    state.phase == Working,
    state' = { ...state, phase: Requested }
  }
  // The staff confirms the stop with what the attempt left; the shared rule settles it.
  action stop = {
    nondet found = Set(Finished, NotStarted, Partly).oneOf()
    all { state.phase == Requested,
      state' = { ...state, phase: Dropped, found: found, settled: settledWith(found) } }
  }
  // The session ends before the staff confirms: the drop carries no finding (B13).
  action end = all {
    state.phase == Requested,
    state' = { ...state, phase: Dropped, found: None, settled: settledWith(None),
      settledAfterEnd: true }
  }
  // The sender reports what the ended attempt left; that finding settles the drop (B20).
  action settle = {
    nondet found = Set(Finished, NotStarted, Partly).oneOf()
    all { state.phase == Dropped, not(settledNow),
      state' = { ...state, found: found, settled: settledWith(found) } }
  }
  // An engine restart re-reads the drop and its finding from the journal.
  action restart = all { state.phase == Dropped, not(state.successor),
    state' = { ...state, restarted: true } }
  // The successor starts only on a dropped predecessor whose shared reading is settled.
  action start = all {
    state.phase == Dropped, not(state.successor),
    (settledNow or not(settledBeforeStart)),
    state' = { ...state, successor: true }
  }
  action step = any { requestStop, stop, end, settle, restart, start, state' = state }

  // A started successor's predecessor is dropped and settled by the shared rule.
  val Safety = not(state.successor) or (state.phase == Dropped and settledNow)
  // The staff confirmed the stop, the engine restarted, and the successor started.
  val Success = settledNow and not(state.settledAfterEnd) and state.restarted and state.successor
  // The session ended first, then the sender's settle move let the successor start.
  val Fault = settledNow and state.settledAfterEnd and state.restarted and state.successor
}
module settledDrop {
  import settledDropCase(settledBeforeStart = true).* from "./settledDrop"
}
module settledDropMutant {
  import settledDropCase(settledBeforeStart = false).* from "./settledDrop"
}
