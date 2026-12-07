// A second retry after another moving-artifact miss is declined.
//
// The sender may send the work again once. A second `MovingArtifact` assessment must not
// start a third attempt: `retryGuard` makes the second `tryAgain` a recorded decline
// instead. Without it the attempt count grows without a bound on the same proposal.
//
// The stale-basis refusal is `fixOwnerChoice`; this check keeps `basisGuard` at its
// faithful value so its one mutant certifies only the retry.
module fixOwnerRetry {
  import fixOwnerChoiceCase(basisGuard = true, retryGuard = true).* from "./fixOwnerChoice"
}
module fixOwnerRetryMutant {
  import fixOwnerChoiceCase(basisGuard = true, retryGuard = false).* from "./fixOwnerChoice"
}
