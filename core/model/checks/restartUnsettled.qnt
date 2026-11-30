// An attempt that crashes restarts its task to Sent with the unsettled reading: the
// replacement pickup is handed the observation brief, and neither a second session end nor
// an engine restart clears the duty. A partial execution leaves the same reading.
//
// `started` and `results` are the journal facts. `duty` is the reading the restart derives;
// the mutant drops it at the restart, so the replacement is handed fresh work.
//
// Registered check (crash, partial execution).
module restartUnsettledCase {
  const restartKeepsDuty: bool
  type Phase = Sent | Working
  type Brief = None | Fresh | Observe

  var state: {
    phase: Phase, session: int, started: int, results: int, duty: bool, crashed: bool,
    partial: bool, secondEnd: bool, recovered: bool, done: bool, firstBrief: Brief, secondBrief: Brief,
    freshOnBegan: bool
  }

  action init = state' = {
    phase: Sent, session: 0, started: 0, results: 0, duty: false, crashed: false,
    partial: false, secondEnd: false, recovered: false, done: false, firstBrief: None, secondBrief: None,
    freshOnBegan: false
  }
  // The first pickup starts the attempt with a fresh brief; no attempt preceded it.
  action begin = all { state.phase == Sent, state.session == 0, state.started == 0,
    state' = { ...state, phase: Working, session: 1, started: 1 } }
  // The session is observed Ended and the task restarts to Sent with the attempt
  // unresolved. The guard decides whether the reading survives the restart.
  action crash = all { state.phase == Working, state.session == 1,
    state' = { ...state, phase: Sent, session: 0, duty: restartKeepsDuty, crashed: true } }
  action partial = all { state.phase == Working, state.session == 1,
    state' = { ...state, phase: Sent, session: 0, duty: restartKeepsDuty, crashed: true,
      partial: true } }
  // The replacement pickup reads the duty: it is handed the observation, never fresh work.
  // A second session end or an engine restart leaves the reading in place.
  action pickup = {
    nondet brief = Set(Fresh, Observe).oneOf()
    all {
      state.phase == Sent, state.session == 0, state.crashed, not(state.done),
      not(state.duty and brief == Fresh),
      state' = { ...state, phase: Working, session: 2, started: state.started + 1,
        done: state.recovered,
        firstBrief: if (state.secondEnd) state.firstBrief else brief,
        secondBrief: if (state.secondEnd) brief else state.secondBrief,
        freshOnBegan: state.freshOnBegan or (state.started > state.results and brief == Fresh) }
    }
  }
  action secondEnd = all { state.phase == Working, state.session == 2, not(state.secondEnd),
    not(state.recovered), state' = { ...state, phase: Sent, session: 0, secondEnd: true } }
  action recover = all { state.phase == Sent, state.secondEnd, not(state.recovered),
    state' = { ...state, recovered: true } }
  action step = any { begin, crash, partial, pickup, secondEnd, recover, state' = state }

  // No pickup hands fresh work while an earlier attempt has no reported result.
  val Safety = not(state.freshOnBegan)
  // The replacement is handed the observation after the crash, the second end and the
  // engine restart.
  val Success = state.crashed and not(state.partial) and state.firstBrief == Observe and
    state.secondEnd and state.recovered and state.done and state.secondBrief == Observe
  val Fault = state.partial and state.firstBrief == Observe and
    state.secondEnd and state.recovered and state.done and state.secondBrief == Observe
}
module restartUnsettled {
  import restartUnsettledCase(restartKeepsDuty = true).* from "./restartUnsettled"
}
module restartUnsettledMutant {
  import restartUnsettledCase(restartKeepsDuty = false).* from "./restartUnsettled"
}
