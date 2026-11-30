// A report that the owner's acceptance rests on belongs to this review's child.
//
// `servedGuard` makes the host's report name the child and lifetime of the open review.
// Without it a report from another child (the host's earlier lifetime, or a report that
// never served this review) moves the proposal to the owner with `reviewLive` false, and
// the owner's acceptance is recorded as early.
//
// The departed-host claim is `onboardingReview`; this check keeps `liveGuard` at its
// faithful value so its one mutant certifies only the child the report belongs to.
module onboardingServed {
  import onboardingReviewCase(liveGuard = true, servedGuard = true).* from "./onboardingReview"
}
module onboardingServedMutant {
  import onboardingReviewCase(liveGuard = true, servedGuard = false).* from "./onboardingReview"
}
