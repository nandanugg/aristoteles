// A project-wide setting changes only by an accepted Settings proposal, and work that is
// already running keeps the retry limit it started under.
//
// The project starts on the built-in default (1). A reviewed Settings proposal is accepted
// (0), the first attempt begins under 0, and a second proposal (2) is accepted while that
// attempt is still running: the running attempt keeps 0, while a second task that starts
// after the acceptance pins 2. The one guard, `acceptedOnly`, gates both the hidden change
// (a setting changed with no accepted proposal) and the rewrite of a running pin; the
// mutant drops it and both bad paths commit.
module settingsProposalCase {
  const acceptedOnly: bool
  type Limit = Default | Zero | Two
  type Unit = NotStarted | Running(Limit) | Reviewed({ pinned: Limit, used: Limit })

  var state: {
    accepted: Limit,
    proposed: bool,
    first: Unit,
    second: Unit,
    refused: bool,
    badUnreviewed: bool,
    badPinned: bool,
  }

  pure def running(unit: Unit): bool = match unit {
    | Running(_) => true
    | _ => false
  }
  pure def pinnedOf(unit: Unit): Limit = match unit {
    | Running(limit) => limit
    | _ => Default
  }
  pure def reviewed(unit: Unit): bool = match unit {
    | Reviewed(_) => true
    | _ => false
  }
  pure def used(unit: Unit): Limit = match unit {
    | Reviewed(review) => review.used
    | _ => Default
  }

  action init = {
    state' = { accepted: Default, proposed: false, first: NotStarted, second: NotStarted,
      refused: false, badUnreviewed: false, badPinned: false }
  }
  action propose = all { not(state.proposed), state' = { ...state, proposed: true } }
  action accept = all { state.proposed, state.accepted == Default, state' = { ...state, accepted: Zero } }
  action startFirst = all { state.first == NotStarted, state' = { ...state, first: Running(state.accepted) } }
  action startSecond = all { state.second == NotStarted, state' = { ...state, second: Running(state.accepted) } }
  // A newer version is accepted while the first attempt is still running. The running attempt
  // keeps its pinned value; only the project's accepted version moves.
  action acceptWhileRunning = all {
    state.accepted == Zero, state.first == Running(Zero),
    if (acceptedOnly) state' = { ...state, accepted: Two }
    else state' = { ...state, accepted: Two, first: Running(Two), badPinned: true }
  }
  action reportFirst = all {
    running(state.first),
    state' = { ...state, first: Reviewed({ pinned: pinnedOf(state.first), used: pinnedOf(state.first) }) },
  }
  action reportSecond = all {
    running(state.second),
    state' = { ...state, second: Reviewed({ pinned: pinnedOf(state.second), used: pinnedOf(state.second) }) },
  }
  // A setting changed outside the reviewed proposal path; only the mutant allows it.
  action changeHidden = all {
    if (acceptedOnly) state' = { ...state, refused: true }
    else state' = { ...state, accepted: Two, badUnreviewed: true }
  }
  action step = any { propose, accept, startFirst, startSecond, acceptWhileRunning, reportFirst, reportSecond,
    changeHidden, state' = state }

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
  // The running attempt kept its pinned 0 while the project moved to 2, and the hidden change
  // was refused.
  val Fault = state.proposed and state.accepted == Two and reviewed(state.first) and used(state.first) == Zero and
    state.refused
}
module settingsProposal {
  import settingsProposalCase(acceptedOnly = true).* from "./settingsProposal"
}
module settingsProposalMutant {
  import settingsProposalCase(acceptedOnly = false).* from "./settingsProposal"
}
