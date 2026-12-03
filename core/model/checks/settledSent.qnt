// A Sent task whose earlier attempt's result is retained (the tryAgain state) needs no
// finding when the sender drops it: the retained result is the observation, so the dropped
// attempt is settled and a Serial Finished successor may start. `carriesRetained` is the
// derivation under test; the mutant reports the retained drop as unsettled.
//
// Registered check (dependency failure, partial execution).
module settledSentCase {
  const carriesRetained: bool
  type Phase = Sent | Dropped
  type Found = None | Finished | NotStarted | Partly

  var state: {
    phase: Phase, retained: bool, found: Found, settled: bool,
    restarted: bool, successor: bool,
  }

  action init = {
    nondet retained = Set(false, true).oneOf()
    state' = { phase: Sent, retained: retained, found: None, settled: false,
      restarted: false, successor: false }
  }
  // The sender drops the tryAgain state with no finding; the retained result already
  // settles the attempt. The mutant forgets it.
  action dropRetained = all {
    state.phase == Sent, state.retained,
    state' = { ...state, phase: Dropped, found: None, settled: carriesRetained }
  }
  // An unretained Sent drop states its finding; the finding settles it.
  action dropFound = {
    nondet found = Set(Finished, NotStarted, Partly).oneOf()
    all { state.phase == Sent, not(state.retained),
      state' = { ...state, phase: Dropped, found: found, settled: true } }
  }
  // An engine restart re-reads the drop and its observation from the journal.
  action restart = all { state.phase == Dropped, not(state.successor),
    state' = { ...state, restarted: true } }
  // A Serial Finished successor starts only on a settled dropped predecessor.
  action start = all { state.phase == Dropped, state.settled, not(state.successor),
    state' = { ...state, successor: true } }
  action step = any { dropRetained, dropFound, restart, start, state' = state }

  // A retained drop is settled, and a started successor's predecessor is settled.
  val Safety = all {
    not(state.retained and state.phase == Dropped and not(state.settled)),
    not(state.successor) or (state.phase == Dropped and state.settled),
  }
  // The retained result settles the drop and the successor starts.
  val Success = state.retained and state.phase == Dropped and state.settled and
    state.restarted and state.successor
  // The unretained partial path states its finding, settles, and the successor starts.
  val Fault = not(state.retained) and state.phase == Dropped and state.settled and
    state.restarted and state.successor
}
module settledSent {
  import settledSentCase(carriesRetained = true).* from "./settledSent"
}
module settledSentMutant {
  import settledSentCase(carriesRetained = false).* from "./settledSent"
}
