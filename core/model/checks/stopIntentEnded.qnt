// Re-stopping an already-ended child does not fail: the run record is removed once and
// reconciliation still reaches the stop-intent step.
//
// The acceptance confirmed its child's stop, then the process died before unlinking the
// record or clearing the intent. On restart the run-record sweep calls stop on a pane
// that already reports ended. `stopIdempotent` is the guard: an ended pane is a completed
// stop, so the record is unlinked once and the loop continues. Without it stopBootstrap
// throws, the whole reconciliation fails and the intent loop after it never runs.
module stopIntentEndedCase {
  const stopIdempotent: bool
  var state: {
    record: bool, removed: int, intent: bool, failed: bool,
    reachedIntent: bool, reconciled: bool, restarts: int,
  }
  action init = state' = {
    record: true, removed: 0, intent: true, failed: false,
    reachedIntent: false, reconciled: false, restarts: 0,
  }
  // The sweep reaches the survived record; its pane already reports ended.
  action reStop = all {
    state.record, not(state.failed),
    if (stopIdempotent)
      state' = { ...state, record: false, removed: state.removed + 1,
        intent: false, reachedIntent: true, reconciled: true }
    else state' = { ...state, failed: true },
  }
  // A second restart finds no record; the intent step still runs, once more and harmlessly.
  action restartAgain = all {
    state.reconciled, not(state.record), state.restarts == 0,
    state' = { ...state, restarts: 1, intent: false, reachedIntent: true },
  }
  action step = any { reStop, restartAgain, state' = state }
  // The ended child is a completed stop: no failure, one unlink, and the intent step is
  // reached before reconciliation ends.
  val Safety = not(state.failed) and state.removed <= 1 and
    state.record == (state.removed == 0) and
    (state.reachedIntent implies (not(state.record) and not(state.intent))) and
    (state.reconciled implies state.reachedIntent)
  // The interrupted stop: record unlinked once, intent cleared, reconciliation complete.
  val Success = state.reconciled and state.restarts == 0 and state.removed == 1 and
    not(state.record) and state.reachedIntent and not(state.intent)
  // A second restart: nothing left to unlink, the intent step still runs and changes nothing.
  val Fault = state.reconciled and state.restarts == 1 and state.removed == 1 and
    not(state.record) and state.reachedIntent and not(state.intent)
}
module stopIntentEnded {
  import stopIntentEndedCase(stopIdempotent = true).* from "./stopIntentEnded"
}
module stopIntentEndedMutant {
  import stopIntentEndedCase(stopIdempotent = false).* from "./stopIntentEnded"
}
