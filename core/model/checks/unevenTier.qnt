// Each task records the outcomes for its own tier.
//
// A review names one tier: Direction for the whole work, Standard for a direct or handoff
// part, Rule for a leaf piece. `tierGuard` refuses a review that names another tier, so a
// result can never record another task's outcome. Without the guard the foreign-tier report
// is recorded and the result no longer matches the tier that owes the review.
//
// The unchanged-lines rule is `unevenReview`; this check keeps `checkChangedLines` at its
// faithful value so its one mutant certifies only the tier.
module unevenTier {
  import unevenReviewCase(checkChangedLines = true, tierGuard = true).* from "./unevenReview"
}
module unevenTierMutant {
  import unevenReviewCase(checkChangedLines = true, tierGuard = false).* from "./unevenReview"
}
