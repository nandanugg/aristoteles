// A workflow confirmation is a stage whose REVIEWER role is served by a Human. The person's
// ordinary review facts move the stage next or back; AI staff and the owner cannot submit that
// person's review. `reviewByHuman` is the one authorization guard; `oneReview` and `current`
// are the duplicate and stale-return guards and get their own deterministic refusal paths.
// The mutant lets a non-Human review land, so Safety fails.
module humanStageCase {
  const reviewByHuman: bool
  const oneReview: bool
  const current: bool
  type Reviewer = Human | Staff | Owner
  type Verdict = Holds | Breaks
  type Phase = Working | Reviewing | Done | Back
  type Review = { by: Reviewer, verdict: Verdict }
  var state: {
    servedBy: Reviewer, phase: Phase, reviews: Set[Review],
    feedback: Set[int], refused: Set[int],
  }
  action init = state' = {
    servedBy: Staff, phase: Working, reviews: Set(), feedback: Set(), refused: Set(),
  }
  action assignHuman = all {
    state.servedBy != Human,
    state' = { ...state, servedBy: Human },
  }
  action aiWorks = all {
    state.phase == Working,
    state' = { ...state, phase: Reviewing },
  }
  action humanHolds = all {
    state.servedBy == Human,
    state.phase == Reviewing,
    state.reviews.size() == 0,
    state' = { ...state, phase: Done,
      reviews: state.reviews.union(Set({ by: Human, verdict: Holds })) },
  }
  action humanBreaks = all {
    state.servedBy == Human,
    state.phase == Reviewing,
    state.reviews.size() == 0,
    state' = { ...state, phase: Back,
      reviews: state.reviews.union(Set({ by: Human, verdict: Breaks })),
      feedback: state.feedback.union(Set(1)) },
  }
  action tryAiReview = all {
    state.phase == Reviewing,
    if (reviewByHuman) state' = { ...state, refused: state.refused.union(Set(1)) }
    else state' = { ...state, phase: Done,
      reviews: state.reviews.union(Set({ by: Staff, verdict: Holds })) },
  }
  action tryOwnerReview = all {
    state.phase == Reviewing,
    if (reviewByHuman) state' = { ...state, refused: state.refused.union(Set(2)) }
    else state' = { ...state, phase: Done,
      reviews: state.reviews.union(Set({ by: Owner, verdict: Holds })) },
  }
  action tryDuplicate = all {
    state.phase == Done,
    state.reviews.size() == 1,
    if (oneReview) state' = { ...state, refused: state.refused.union(Set(3)) }
    else state' = { ...state, reviews: state.reviews.union(Set({ by: Human, verdict: Holds })) },
  }
  action tryStaleBack = all {
    state.phase == Done,
    if (current) state' = { ...state, refused: state.refused.union(Set(4)) }
    else state' = { ...state, phase: Back },
  }
  action step = any { assignHuman, aiWorks, humanHolds, humanBreaks, tryAiReview,
    tryOwnerReview, tryDuplicate, tryStaleBack, state' = state }
  // Only the assigned Human reviewed this stage, once; a Done stage carries a holding review,
  // and a returned stage carries a break rather than a stale return of a held result.
  val Safety = all {
    state.reviews.forall(review => review.by == Human),
    state.reviews.size() <= 1,
    state.phase == Done implies state.reviews.exists(review => review.verdict == Holds),
    state.phase == Back implies state.reviews.forall(review => review.verdict == Breaks),
    state.feedback.size() <= 1,
  }
  // The person's own holding review moved the stage to Done; no non-person tried the review.
  val Success = all {
    state.servedBy == Human, state.phase == Done,
    state.reviews.size() == 1, state.refused.size() == 0,
  }
  // AI staff, the owner, a duplicate, and a stale return were each refused; the stage is Done.
  val Fault = all {
    state.phase == Done, Set(1, 2, 3, 4).subseteq(state.refused),
    state.reviews.exists(review => review.verdict == Holds),
  }
}
module humanStage {
  import humanStageCase(reviewByHuman = true, oneReview = true, current = true).* from "./humanStage"
}
module humanStageMutant {
  import humanStageCase(reviewByHuman = false, oneReview = true, current = true).* from "./humanStage"
}
