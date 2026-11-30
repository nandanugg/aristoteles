// A Done return joins the work queue for its role; pickup checks the staff's slot.
//
// One Done part receives a `Break`. Whatever its previous session state (Live, Paused or
// Ended), the part returns to Sent and waits for whichever staff serves its role now.
// Paused holds only work in progress, never a returned Done part. A pickup from Sent
// starts a fresh attempt only while the role's staff has a free subagent slot; otherwise
// the part stays queued. The guard is `joinsQueue`; the mutant resumes live and paused
// sessions directly, bypassing the queue.
module parentReturnsExecutorCase {
  const joinsQueue: bool
  type Session = Live | Paused | Ended
  type Slot = Free | Full
  type Phase = Done | Sent | Working
  var state: { session: Session, slot: Slot, phase: Phase, returned: bool, picked: bool, refused: bool }

  pure def afterReturn(session: Session): Phase =
    if (joinsQueue) Sent else if (session == Ended) Sent else Working

  action init = {
    nondet session = Set(Live, Paused, Ended).oneOf()
    nondet slot = Set(Free, Full).oneOf()
    state' = { session: session, slot: slot, phase: Done, returned: false, picked: false, refused: false }
  }
  // The part's own Done -> back event carries the break; it joins the queue for its role.
  action back = all { state.phase == Done,
    state' = { ...state, phase: afterReturn(state.session), returned: true } }
  // Pickup from the queue checks the staff's free subagent slot.
  action pickup = all { state.phase == Sent,
    state' = if (state.slot == Free) { ...state, phase: Working, picked: true }
      else { ...state, refused: true } }
  action step = any { back, pickup, state' = state }

  // A return waits in Sent until a pickup with a free slot; it never resumes directly.
  val Safety = (not(state.returned) or state.picked or state.phase == Sent)
    and (not(state.picked) or (state.phase == Working and state.slot == Free))
  // A queued return is picked up when the role has a free slot.
  val Success = state.returned and state.picked and state.phase == Working and state.slot == Free
  // A full staff refuses the pickup and the part stays queued.
  val Fault = state.returned and state.refused and state.phase == Sent and state.slot == Full
}
module parentReturnsExecutor { import parentReturnsExecutorCase(joinsQueue = true).* from "./parentReturnsExecutor" }
module parentReturnsExecutorMutant { import parentReturnsExecutorCase(joinsQueue = false).* from "./parentReturnsExecutor" }
