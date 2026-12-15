// Accept and activate accepts every waiting onboarding draft and enters Activating in one
// append; no partial acceptance ever leaves the project in Onboarding.
//
// `acceptsTogether` is the guard: without it one waiting draft can be accepted alone while
// the project stays in Onboarding, and Safety fails.
//
// Registered check (config changes, human intervention).
module onboardingAcceptCase {
  import activation.* from "../activation"
  const acceptsTogether: bool
  pure val drafts = Set(1, 2)
  var state: {
    record: Record, waiting: Set[int], accepted: Set[int], refused: bool,
  }
  action init = state' = {
    record: open(unopened, false), waiting: drafts, accepted: Set(), refused: false,
  }
  // The owner's one control accepts every waiting draft and moves the project out of
  // Onboarding in one atomic step.
  action acceptAndActivate = {
    val moved = move(state.record, ActivationNext, Activating)
    all {
      state.record.phase == Onboarding,
      state.waiting != Set(),
      moved.phase == Activating,
      state' = { ...state, record: moved,
        accepted: state.accepted.union(state.waiting), waiting: Set() },
    }
  }
  // Accepting one draft alone would leave the project in Onboarding; the guard refuses it.
  action acceptDraft = {
    nondet draft = state.waiting.oneOf()
    all {
      state.record.phase == Onboarding,
      state.waiting != Set(),
      if (acceptsTogether)
        state' = { ...state, refused: true }
      else
        state' = { ...state, waiting: state.waiting.exclude(Set(draft)),
          accepted: state.accepted.union(Set(draft)) },
    }
  }
  // The host then commits activation, moving Activating to Started and opening work.
  action activate = {
    val moved = move(state.record, ActivationNext, Started)
    all {
      state.record.phase == Activating,
      state.accepted == drafts,
      moved.phase == Started,
      state' = { ...state, record: moved },
    }
  }
  action step = any { acceptAndActivate, acceptDraft, activate, state' = state }
  val Safety =
    // Never some drafts accepted: the accepted set is empty or every draft.
    (state.accepted == Set() or state.accepted == drafts) and
    // Accepting any draft leaves Onboarding in the same step.
    (state.record.phase == Onboarding implies state.accepted == Set()) and
    (state.record.phase != Onboarding implies state.accepted == drafts)
  // Every waiting draft accepted and the project Started.
  val Success = state.record.phase == Started and state.accepted == drafts and
    state.waiting == Set() and not(state.refused)
  // A lone draft accept is refused and leaves the project Onboarding.
  val Fault = state.refused and state.record.phase == Onboarding and
    state.accepted == Set() and state.waiting == drafts
}
module onboardingAccept {
  import onboardingAcceptCase(acceptsTogether = true).* from "./onboardingAccept"
}
module onboardingAcceptMutant {
  import onboardingAcceptCase(acceptsTogether = false).* from "./onboardingAccept"
}
