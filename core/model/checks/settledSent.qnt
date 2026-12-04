// A Sent task whose earlier attempt's result is retained (the tryAgain state) needs no
// finding when the sender drops it: the retained result is the observation, so the dropped
// attempt is settled and a Serial Finished successor may start. The settlement reading is the
// shared `ownUnsettled`; `carriesRetained` is the shared `settlesRetained` flag. The mutant
// forgets the retained observation and reports the retained drop as unsettled.
//
// Registered check (dependency failure, partial execution).
module settledSentCase {
  const carriesRetained: bool
  import derivation(
    settlesFound = true, settlesRetained = carriesRetained, requestedOwesNone = false,
    resultNeedsDone = true, queueBlocks = true).* from "../lines"
  type Phase = Sent | Dropped
  type Found = None | Finished | NotStarted | Partly

  pure def hasFound(found: Found): bool = found != None
  pure def settledWith(found: Found, retained: bool): bool =
    ownUnsettled({ ...baseFacts, phase: DDropped, own: Attempted(1), found: hasFound(found),
      observed: if (retained) Carried(1) else NoCarry }) == NoAttempt
  pure def settledNow: bool = settledWith(state.found, state.retained)

  var state: {
    phase: Phase, retained: bool, found: Found, settled: bool,
    restarted: bool, successor: bool,
  }

  action init = {
    nondet retained = Set(false, true).oneOf()
    state' = { phase: Sent, retained: retained, found: None, settled: false,
      restarted: false, successor: false }
  }
  // The sender drops the tryAgain state with no finding; the shared reading settles it.
  action dropRetained = all {
    state.phase == Sent, state.retained,
    state' = { ...state, phase: Dropped, found: None,
      settled: settledWith(None, true) }
  }
  // An unretained Sent drop states its finding; the finding settles it.
  action dropFound = {
    nondet found = Set(Finished, NotStarted, Partly).oneOf()
    all { state.phase == Sent, not(state.retained),
      state' = { ...state, phase: Dropped, found: found, settled: settledWith(found, false) } }
  }
  // An engine restart re-reads the drop and its observation from the journal.
  action restart = all { state.phase == Dropped, not(state.successor),
    state' = { ...state, restarted: true } }
  // A Serial Finished successor starts only on a shared-settled dropped predecessor.
  action start = all { state.phase == Dropped, settledNow, not(state.successor),
    state' = { ...state, successor: true } }
  action step = any { dropRetained, dropFound, restart, start, state' = state }

  // A retained drop is settled, and a started successor's predecessor is settled.
  val Safety = all {
    not(state.retained and state.phase == Dropped and not(settledNow)),
    not(state.successor) or (state.phase == Dropped and settledNow),
  }
  // The retained result settles the drop and the successor starts.
  val Success = state.retained and state.phase == Dropped and settledNow and
    state.restarted and state.successor
  // The unretained partial path states its finding, settles, and the successor starts.
  val Fault = not(state.retained) and state.phase == Dropped and settledNow and
    state.restarted and state.successor
}
module settledSent {
  import settledSentCase(carriesRetained = true).* from "./settledSent"
}
module settledSentMutant {
  import settledSentCase(carriesRetained = false).* from "./settledSent"
}
