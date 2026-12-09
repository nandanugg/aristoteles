// A report that the owner's acceptance rests on belongs to this review's child.
//
// The claim covers a non-onboarding proposal, the only kind that still has a fresh review;
// an onboarding draft submits straight to the owner. `servedGuard` makes the host's report
// name the child and lifetime of the open review. Without it a report from another child
// (the host's earlier lifetime, or a report that never served this review) moves the proposal
// to the owner with `reviewLive` false, and the owner's acceptance is recorded as early.
//
// The departed-host claim is `workProposalReview`; this check keeps `liveGuard` at its
// faithful value so its one mutant certifies only the child the report belongs to.
module workProposalServed {
  import workProposalReviewCase(liveGuard = true, servedGuard = true).* from "./workProposalReview"
}
module workProposalServedMutant {
  import workProposalReviewCase(liveGuard = true, servedGuard = false).* from "./workProposalReview"
}
