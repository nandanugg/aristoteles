// A project setting changes only by an accepted Settings proposal, and a review uses the retry
// limit its attempt pinned when it began.
//
// The project starts on the built-in default (1). A reviewed proposal is accepted (0), the first
// attempt begins under 0, and a second proposal (2) is accepted while that attempt still runs:
// the running attempt keeps 0 while a task that starts after the acceptance pins 2. One guard,
// `acceptedOnly`, refuses a setting changed with no accepted proposal, a rewrite of the running
// pin, and a review that reads the project's current value instead of the pin. The mutant drops
// it, so all three bad moves commit.
module settingsProposalCase {
  const acceptedOnly: bool
  type Limit = Default | Zero | Two
  type Unit = NotStarted | Running(Limit) | Reviewed({ pinned: Limit, used: Limit })

  var state: {
    accepted: Limit, proposed: bool, first: Unit, second: Unit,
    refused: bool, badUnreviewed: bool, badPinned: bool,
  }

  pure def running(unit: Unit): bool = match unit { | Running(_) => true | _ => false }
  pure def pinnedOf(unit: Unit): Limit = match unit { | Running(limit) => limit | _ => Default }
  pure def reviewed(unit: Unit): bool = match unit { | Reviewed(_) => true | _ => false }
  pure def used(unit: Unit): Limit = match unit { | Reviewed(review) => review.used | _ => Default }

  action init = {
    state' = { accepted: Default, proposed: false, first: NotStarted, second: NotStarted,
      refused: false, badUnreviewed: false, badPinned: false }
  }
  action propose = all { not(state.proposed), state' = { ...state, proposed: true } }
  action accept = all { state.proposed, state.accepted == Default, state' = { ...state, accepted: Zero } }
  action startFirst = all { state.first == NotStarted, state' = { ...state, first: Running(state.accepted) } }
  action startSecond = all { state.second == NotStarted, state' = { ...state, second: Running(state.accepted) } }
  // A newer version is accepted while the first attempt runs; the running attempt keeps its pin.
  action acceptWhileRunning = all {
    state.accepted == Zero, state.first == Running(Zero),
    state' = { ...state, accepted: Two }
  }
  // The review reads the value its attempt pinned; the mutant reads the current accepted value.
  action reportFirst = all {
    running(state.first),
    state' = { ...state, first: Reviewed({
      pinned: pinnedOf(state.first),
      used: if (acceptedOnly) pinnedOf(state.first) else state.accepted,
    }) },
  }
  action reportSecond = all {
    running(state.second),
    state' = { ...state, second: Reviewed({ pinned: pinnedOf(state.second), used: pinnedOf(state.second) }) },
  }
  // The mutant rewrites the running attempt's pin; the guard refuses the rewrite.
  action rewritePinned = all {
    state.accepted == Two, state.first == Running(Zero),
    if (acceptedOnly) state' = { ...state, refused: true }
    else state' = { ...state, first: Running(Two), badPinned: true }
  }
  // A setting changed outside the reviewed proposal path; only the mutant allows it.
  action changeHidden = all {
    if (acceptedOnly) state' = { ...state, refused: true }
    else state' = { ...state, accepted: Two, badUnreviewed: true }
  }
  action step = any { propose, accept, startFirst, startSecond, acceptWhileRunning, reportFirst, reportSecond,
    rewritePinned, changeHidden, state' = state }

  val Safety = all {
    not(state.badUnreviewed), not(state.badPinned),
    // A setting is never away from the built-in default without an accepted proposal.
    (state.accepted == Zero or state.accepted == Two) implies state.proposed,
    // A review uses the value its attempt pinned when it began.
    match state.first { | Reviewed(review) => review.used == review.pinned | _ => true },
    match state.second { | Reviewed(review) => review.used == review.pinned | _ => true },
  }
  // The first attempt kept 0 through the acceptance, and a task that started after it read 2.
  val Success = state.proposed and state.accepted == Two and reviewed(state.first) and used(state.first) == Zero and
    reviewed(state.second) and used(state.second) == Two
  // The running attempt kept its pinned 0 while the project moved to 2, and the bad moves were refused.
  val Fault = state.proposed and state.accepted == Two and reviewed(state.first) and used(state.first) == Zero and
    state.refused
}
module settingsProposal { import settingsProposalCase(acceptedOnly = true).* from "./settingsProposal" }
module settingsProposalMutant { import settingsProposalCase(acceptedOnly = false).* from "./settingsProposal" }
