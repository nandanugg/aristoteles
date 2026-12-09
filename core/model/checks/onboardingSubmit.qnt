// An onboarding proposal reaches the owner with review None; a work proposal only after a
// fresh review serves it.
//
// `submitOnboarding` uses the direct edge, while `submitWork` must enter ProposalReview and
// `reviewWork` moves it to the owner. `directGuard` refuses the action that would send a work
// proposal straight to the owner. The mutant removes that guard, so a work proposal reaches
// the owner unreviewed and Safety fails.
module onboardingSubmitCase {
  import lines.* from "../lines"
  const directGuard: bool
  var state: {
    onboarding: bool, onboardingReviewNone: bool,
    work: bool, workReview: bool, workReviewing: bool,
    refused: bool, bad: bool,
  }
  action init = state' = {
    onboarding: false, onboardingReviewNone: false,
    work: false, workReview: false, workReviewing: false,
    refused: false, bad: false,
  }
  action submitOnboarding = all {
    proposalPhase(submitToOwner(Drafting(1))) == WaitingForOwner(NoPayload),
    not(state.onboarding),
    state' = { ...state, onboarding: true, onboardingReviewNone: true }
  }
  action submitWork = all {
    proposalPhase(submit(Drafting(1))) == ProposalReview(NoPayload),
    not(state.work), not(state.workReviewing),
    state' = { ...state, workReviewing: true }
  }
  action reviewWork = all {
    state.workReviewing,
    state' = { ...state, workReviewing: false, work: true, workReview: true }
  }
  action submitWorkDirect = all {
    not(directGuard), not(state.work), not(state.workReviewing),
    state' = { ...state, work: true, bad: true }
  }
  action tryDirectWork = all {
    directGuard, not(state.work), not(state.workReviewing),
    state' = { ...state, refused: true }
  }
  action step = any {
    submitOnboarding, submitWork, reviewWork, submitWorkDirect, tryDirectWork, state' = state
  }
  val Safety = not(state.bad) and
    (state.onboarding implies state.onboardingReviewNone) and
    (state.work implies state.workReview)
  val Success = state.onboarding and state.onboardingReviewNone and state.work and state.workReview
  val Fault = state.refused and state.onboarding and state.work and state.workReview
}
module onboardingSubmit {
  import onboardingSubmitCase(directGuard = true).* from "./onboardingSubmit"
}
module onboardingSubmitMutant {
  import onboardingSubmitCase(directGuard = false).* from "./onboardingSubmit"
}
