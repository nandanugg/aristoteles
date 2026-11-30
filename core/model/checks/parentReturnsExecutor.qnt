// A return follows the executor rule: live or paused keeps the work, ended starts fresh.
//
// One Done part receives a `Break`. A live session continues the same attempt now; a
// paused session holds the same attempt on that session until the reset; an ended session
// starts a fresh attempt from Sent. The guard is `resumePaused`; the mutant sends a paused
// part to Sent instead of holding it.
module parentReturnsExecutorCase {
  const resumePaused: bool
  type Session = Live | Paused | Ended
  type Phase = Done | Working | Sent
  var state: { session: Session, phase: Phase, returned: bool }

  pure def resumed(session: Session): Phase =
    if (session == Ended) Sent else if (session == Paused and not(resumePaused)) Sent else Working
  action init = {
    nondet session = Set(Live, Paused, Ended).oneOf()
    state' = { session: session, phase: Done, returned: false }
  }
  // The part's own Done -> back event carries the break; its session decides the phase.
  action back = all { state.phase == Done,
    state' = { ...state, phase: resumed(state.session), returned: true } }
  action step = any { back, state' = state }

  val Safety = not(state.returned) or
    (state.phase == Working and state.session != Ended) or
    (state.phase == Sent and state.session == Ended)
  // A paused part keeps its work for the reset.
  val Success = state.returned and state.session == Paused and state.phase == Working
  // An ended session starts a fresh attempt from Sent.
  val Fault = state.returned and state.session == Ended and state.phase == Sent
}
module parentReturnsExecutor { import parentReturnsExecutorCase(resumePaused = true).* from "./parentReturnsExecutor" }
module parentReturnsExecutorMutant { import parentReturnsExecutorCase(resumePaused = false).* from "./parentReturnsExecutor" }
