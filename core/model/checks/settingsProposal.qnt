// A project setting changes only by an accepted Settings proposal.
//
// `acceptedOnly` is the guard: an unproposed or unaccepted setting change is refused. The
// mutant commits the hidden change, leaving the project on a value no proposal introduced.
// The direct Drafting accept's subject and activation guard is `settingsAccept`.
//
// Registered check (config changes, human intervention).
module settingsProposalCase {
  const acceptedOnly: bool
  type Limit = Default | Zero
  var state: { accepted: Limit, proposed: bool, refused: bool, unchecked: bool }

  action init = state' = { accepted: Default, proposed: false, refused: false, unchecked: false }
  action propose = all { not(state.proposed), state' = { ...state, proposed: true } }
  action accept = all { state.proposed, state.accepted == Default,
    state' = { ...state, accepted: Zero } }
  // A setting changed outside the accepted proposal path; only the mutant allows it.
  action changeHidden = all {
    if (acceptedOnly) state' = { ...state, refused: true }
    else state' = { ...state, accepted: Zero, unchecked: true }
  }
  action step = any { propose, accept, changeHidden, state' = state }

  val Safety = not(state.unchecked) and (state.accepted == Zero implies state.proposed)
  // An accepted proposal moves the setting to its value.
  val Success = state.proposed and state.accepted == Zero and not(state.refused)
  // The hidden change is refused; the setting stays on the built-in default.
  val Fault = state.refused and state.accepted == Default
}
module settingsProposal {
  import settingsProposalCase(acceptedOnly = true).* from "./settingsProposal"
}
module settingsProposalMutant {
  import settingsProposalCase(acceptedOnly = false).* from "./settingsProposal"
}
