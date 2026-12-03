// A review uses the retry limit its attempt pinned when it began, and a newer accepted
// setting never moves the running attempt's pin. The read guard is `readsPinned`: without
// it the review reads the project's current setting. The pin guard is `holdsPinned`: while
// it holds, the acceptance's write to the running pin is refused. Each claim has its own
// row: `settingsPin` keeps `holdsPinned` faithful, `settingsPinHold` keeps `readsPinned`
// faithful.
module settingsPinCase {
  const readsPinned: bool
  const holdsPinned: bool
  type Limit = Zero | Two
  type Unit = NotStarted | Running(Limit) | Reviewed({ pinned: Limit, used: Limit })

  var state: {
    accepted: Limit, first: Unit, second: Unit, acceptedWhileRunning: bool,
  }

  pure def running(unit: Unit): bool = match unit { | Running(_) => true | _ => false }
  pure def pinnedOf(unit: Unit): Limit = match unit { | Running(limit) => limit | _ => Zero }
  pure def reviewed(unit: Unit): bool = match unit { | Reviewed(_) => true | _ => false }
  pure def used(unit: Unit): Limit = match unit { | Reviewed(review) => review.used | _ => Zero }

  action init = state' = { accepted: Zero, first: NotStarted, second: NotStarted,
    acceptedWhileRunning: false }
  action startFirst = all { state.first == NotStarted, state.accepted == Zero,
    state' = { ...state, first: Running(Zero) } }
  action startSecond = all { state.second == NotStarted, state.accepted == Two,
    state' = { ...state, second: Running(Two) } }
  // A newer setting is accepted while the first attempt runs.
  action acceptWhileRunning = all {
    state.accepted == Zero, state.first == Running(Zero),
    state' = { ...state, accepted: Two, acceptedWhileRunning: true }
  }
  // The acceptance's write to the running attempt's pin is refused while `holdsPinned`.
  action rewritePinned = all {
    not(holdsPinned), state.accepted == Two, state.first == Running(Zero),
    state' = { ...state, first: Running(Two) }
  }
  // The review reads the value its attempt pinned; the read mutant uses the current setting.
  action reportFirst = all {
    running(state.first),
    state' = { ...state, first: Reviewed({
      pinned: pinnedOf(state.first),
      used: if (readsPinned) pinnedOf(state.first) else state.accepted,
    }) },
  }
  action reportSecond = all {
    running(state.second),
    state' = { ...state, second: Reviewed({
      pinned: pinnedOf(state.second),
      used: if (readsPinned) pinnedOf(state.second) else state.accepted }) },
  }
  action step = any { startFirst, startSecond, acceptWhileRunning, rewritePinned, reportFirst,
    reportSecond, state' = state }

  val Safety = all {
    // The first attempt began under Zero; the acceptance never moved its pin.
    match state.first {
      | Running(limit) => limit == Zero
      | Reviewed(review) => review.pinned == Zero
      | NotStarted => true
    },
    // Each review used its attempt's pin.
    match state.first { | Reviewed(review) => review.used == review.pinned | _ => true },
    match state.second { | Reviewed(review) => review.used == review.pinned | _ => true },
  }
  // The first review kept its pinned zero and the later attempt read two.
  val Success = state.accepted == Two and reviewed(state.first) and used(state.first) == Zero and
    reviewed(state.second) and used(state.second) == Two
  // The newer acceptance ran while the first attempt worked; the review kept zero.
  val Fault = state.acceptedWhileRunning and state.accepted == Two and reviewed(state.first) and
    used(state.first) == Zero
}
module settingsPin {
  import settingsPinCase(readsPinned = true, holdsPinned = true).* from "./settingsPin"
}
module settingsPinMutant {
  import settingsPinCase(readsPinned = false, holdsPinned = true).* from "./settingsPin"
}
