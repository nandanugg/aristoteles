// Drafting.accept is admitted only for a Settings draft after activation.
//
// The owner accepts a Settings change from Drafting directly, with no submit or review;
// another subject's draft or an onboarding Settings draft is refused. `settingsAcceptGuard`
// is the guard this check's mutant removes: without it any Drafting draft is accepted.
//
// Registered check (config changes, human intervention).
module settingsAcceptCase {
  import lines.* from "../lines"
  const settingsAcceptGuard: bool
  type Stage = Onboarding | Started
  type Kind = Settings | Direction
  type Limit = Default | Zero
  var state: {
    stage: Stage, kind: Kind, proposal: Proposal, accepted: Limit,
    refused: bool, unchecked: bool,
  }

  action init = {
    nondet stage = Set(Onboarding, Started).oneOf()
    nondet kind = Set(Settings, Direction).oneOf()
    state' = { stage: stage, kind: kind, proposal: Drafting(1), accepted: Default,
      refused: false, unchecked: false }
  }

  action acceptDraft = {
    val admitted = state.kind == Settings and state.stage == Started
    all {
      state.proposal == Drafting(1),
      if (admitted or not(settingsAcceptGuard)) {
        val moved = proposalMove(state.proposal, Accept, Accepted(1))
        all {
          moved == Accepted(1),
          state' = { ...state, proposal: moved,
            accepted: if (state.kind == Settings) Zero else state.accepted,
            unchecked: state.unchecked or not(admitted) }
        }
      } else state' = { ...state, refused: true }
    }
  }

  action step = any { acceptDraft, state' = state }

  // A setting that moves came only from the admitted direct accept.
  val Safety = not(state.unchecked) and
    (state.accepted == Zero implies state.proposal == Accepted(1)) and
    (state.kind == Settings and state.stage == Started and state.proposal == Accepted(1)
      implies state.accepted == Zero)
  // A started Settings draft is accepted directly and sets the new value.
  val Success = state.kind == Settings and state.stage == Started and
    state.proposal == Accepted(1) and state.accepted == Zero and not(state.refused)
  // A Direction or onboarding Settings draft is refused and the setting stays default.
  val Fault = state.refused and state.proposal == Drafting(1) and
    state.accepted == Default and not(state.unchecked)
}
module settingsAccept {
  import settingsAcceptCase(settingsAcceptGuard = true).* from "./settingsAccept"
}
module settingsAcceptMutant {
  import settingsAcceptCase(settingsAcceptGuard = false).* from "./settingsAccept"
}
