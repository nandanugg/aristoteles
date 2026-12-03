// A review uses the retry limit its attempt pinned when it began; a newer accepted setting
// never moves the running attempt's pin.
//
// `pinHeld` is the guard: the running attempt keeps its value and the review reads it. The
// mutant lets the acceptance rewrite the running pin and the review read the project's
// current value instead.
//
// Registered check (config changes, out of order).
module settingsPinCase {
  const pinHeld: bool
  type Limit = Zero | Two
  type Unit = NotStarted | Running(Limit) | Reviewed({ pinned: Limit, used: Limit })

  var state: {
    accepted: Limit, first: Unit, second: Unit, refused: bool, badPinned: bool,
  }

  pure def running(unit: Unit): bool = match unit { | Running(_) => true | _ => false }
  pure def pinnedOf(unit: Unit): Limit = match unit { | Running(limit) => limit | _ => Zero }
  pure def reviewed(unit: Unit): bool = match unit { | Reviewed(_) => true | _ => false }
  pure def used(unit: Unit): Limit = match unit { | Reviewed(review) => review.used | _ => Zero }

  // The first attempt began under the accepted zero before the newer acceptance.
  action init = state' = { accepted: Zero, first: NotStarted, second: NotStarted,
    refused: false, badPinned: false }
  action startFirst = all { state.first == NotStarted,
    state' = { ...state, first: Running(state.accepted) } }
  action startSecond = all { state.second == NotStarted,
    state' = { ...state, second: Running(state.accepted) } }
  // A newer setting is accepted while the first attempt runs.
  action acceptWhileRunning = all {
    state.accepted == Zero, state.first == Running(Zero),
    state' = { ...state, accepted: Two }
  }
  // The review reads the value its attempt pinned; the mutant reads the current value.
  action reportFirst = all {
    running(state.first),
    state' = { ...state, first: Reviewed({
      pinned: pinnedOf(state.first),
      used: if (pinHeld) pinnedOf(state.first) else state.accepted,
    }) },
  }
  action reportSecond = all {
    running(state.second),
    state' = { ...state, second: Reviewed({
      pinned: pinnedOf(state.second), used: pinnedOf(state.second) }) },
  }
  // A newer acceptance tries to rewrite the running attempt's pin; the guard refuses it.
  action rewritePinned = all {
    state.accepted == Two, state.first == Running(Zero),
    if (pinHeld) state' = { ...state, refused: true }
    else state' = { ...state, first: Running(Two), badPinned: true }
  }
  action step = any { startFirst, startSecond, acceptWhileRunning, reportFirst, reportSecond,
    rewritePinned, state' = state }

  val Safety = not(state.badPinned) and
    match state.first { | Reviewed(review) => review.used == review.pinned | _ => true } and
    match state.second { | Reviewed(review) => review.used == review.pinned | _ => true }
  // The first attempt kept its pinned zero; a task that started after the acceptance read two.
  val Success = state.accepted == Two and reviewed(state.first) and used(state.first) == Zero and
    reviewed(state.second) and used(state.second) == Two
  // The acceptance was refused a rewrite of the running pin, and the review kept zero.
  val Fault = state.refused and reviewed(state.first) and used(state.first) == Zero and
    state.accepted == Two
}
module settingsPin {
  import settingsPinCase(pinHeld = true).* from "./settingsPin"
}
module settingsPinMutant {
  import settingsPinCase(pinHeld = false).* from "./settingsPin"
}
