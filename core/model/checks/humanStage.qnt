// A workflow stage whose direction marks REVIEWER Owner: the existing owner party owes the
// review. The owner's ordinary review facts move the stage next (holds) or back (breaks); AI
// staff and a non-owner cannot submit that review. `reviewByOwner` is the one authorization
// guard; `oneReview` and `current` are the duplicate and stale-return guards and get their own
// deterministic refusal paths. Staffing is AI staff only: no Human is a reviewer kind.
// The mutant lets a non-owner review land, so Safety fails.
module humanStageCase {
  const reviewByOwner: bool
  const oneReview: bool
  const current: bool
  type Reviewer = Staff | Owner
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
  // The direction marks the stage as reviewed by the owner.
  action assignOwner = all {
    state.servedBy != Owner,
    state' = { ...state, servedBy: Owner },
  }
  action aiWorks = all {
    state.phase == Working,
    state' = { ...state, phase: Reviewing },
  }
  action ownerHolds = all {
    state.servedBy == Owner,
    state.phase == Reviewing,
    state.reviews.size() == 0,
    state' = { ...state, phase: Done,
      reviews: state.reviews.union(Set({ by: Owner, verdict: Holds })) },
  }
  action ownerBreaks = all {
    state.servedBy == Owner,
    state.phase == Reviewing,
    state.reviews.size() == 0,
    state' = { ...state, phase: Back,
      reviews: state.reviews.union(Set({ by: Owner, verdict: Breaks })),
      feedback: state.feedback.union(Set(1)) },
  }
  // AI staff can never take an owner-reviewed stage.
  action tryAiReview = all {
    state.phase == Reviewing,
    if (reviewByOwner) state' = { ...state, refused: state.refused.union(Set(1)) }
    else state' = { ...state, phase: Done,
      reviews: state.reviews.union(Set({ by: Staff, verdict: Holds })) },
  }
  // A person who is not the owner is refused too; the model has one owner.
  action tryNonOwnerReview = all {
    state.phase == Reviewing,
    if (reviewByOwner) state' = { ...state, refused: state.refused.union(Set(2)) }
    else state' = { ...state, phase: Done,
      reviews: state.reviews.union(Set({ by: Staff, verdict: Holds })) },
  }
  action tryDuplicate = all {
    state.phase == Done,
    state.reviews.size() == 1,
    if (oneReview) state' = { ...state, refused: state.refused.union(Set(3)) }
    else state' = { ...state, reviews: state.reviews.union(Set({ by: Owner, verdict: Holds })) },
  }
  action tryStaleBack = all {
    state.phase == Done,
    if (current) state' = { ...state, refused: state.refused.union(Set(4)) }
    else state' = { ...state, phase: Back },
  }
  action step = any { assignOwner, aiWorks, ownerHolds, ownerBreaks, tryAiReview,
    tryNonOwnerReview, tryDuplicate, tryStaleBack, state' = state }
  // Only the owner reviewed this stage, once; a Done stage carries a holding review,
  // and a returned stage carries a break rather than a stale return of a held result.
  val Safety = all {
    state.reviews.forall(review => review.by == Owner),
    state.reviews.size() <= 1,
    state.phase == Done implies state.reviews.exists(review => review.verdict == Holds),
    state.phase == Back implies state.reviews.forall(review => review.verdict == Breaks),
    state.feedback.size() <= 1,
  }
  // The owner's own holding review moved the stage to Done; nobody else tried the review.
  val Success = all {
    state.servedBy == Owner, state.phase == Done,
    state.reviews.size() == 1, state.refused.size() == 0,
  }
  // AI staff, a non-owner, a duplicate, and a stale return were each refused; the stage is Done.
  val Fault = all {
    state.phase == Done, Set(1, 2, 3, 4).subseteq(state.refused),
    state.reviews.exists(review => review.verdict == Holds),
  }
}
module humanStage {
  import humanStageCase(reviewByOwner = true, oneReview = true, current = true).* from "./humanStage"
}
module humanStageMutant {
  import humanStageCase(reviewByOwner = false, oneReview = true, current = true).* from "./humanStage"
}
