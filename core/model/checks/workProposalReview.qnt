// A work proposal is served before the owner accepts; a departed host cannot report.
//
// This claim is narrowed to non-onboarding proposals: an onboarding draft submits straight
// to the owner (`lines.submitToOwner`) and has no fresh review to serve. After activation a
// Fix, Contract or new Direction still waits in a host review. A report may move it to the
// owner only when it belongs to this review's child (`servedGuard`) and comes from the live
// host session (`liveGuard`). After the host's session ends and a new lifetime starts, the
// old child's report is refused and the new host must serve the review before acceptance.
// The owner accepts only a proposal a live report served; the acceptance is refused otherwise
// and sets no early flag.
//
// `liveGuard` is the departed-host guard certified by this check's mutant: without it a
// report from the ended session applies, the proposal reaches the owner unserved, and the
// owner's acceptance is recorded as early. The report's child check is `workProposalServed`.
module workProposalReviewCase {
  import lines.* from "../lines"
  import people.* from "../people"
  const liveGuard: bool
  const servedGuard: bool
  // The host serves its role before any proposal has been accepted.
  pure val assignment: Staffing = {
    assignments: Map(1 -> 1), allowance: Map(1 -> 1), subscription: Map(1 -> 1),
    subscriptionLimit: Map(1 -> 1), version: 1
  }
  var state: {
    proposal: Proposal, session: Session, reviewLifetime: int, child: int,
    reviewLive: bool, staleTried: bool, returnedOnce: bool, acceptedEarly: bool
  }
  action init = state' = { proposal: Drafting(1), session: live(1, 1, 1),
    reviewLifetime: 0, child: 0, reviewLive: false, staleTried: false, returnedOnce: false, acceptedEarly: false
  }
  action submitDraft = all {
    submit(state.proposal) != state.proposal,
    state' = { ...state, proposal: submit(state.proposal) }
  }
  action openFreshChild = {
    nondet lifetime = Set(1, 2).oneOf()
    val subject = { id: 0, role: 1, entered: 1, review: Waiting }
    val staff = reviewStaff(assignment, Set(subject), subject, 1, Set(), true)
    all {
      current(state.session, staff, lifetime), reviewProposal(state.proposal, staff) != state.proposal,
      state' = { ...state, proposal: reviewProposal(state.proposal, staff), reviewLifetime: lifetime, child: lifetime + 1 }
    }
  }
  action exit = all {
    current(state.session, 1, 1), state.child == 2,
    state' = { ...state, session: end(state.session), proposal: releaseProposalReview(state.proposal, 1), child: 0 }
  }
  action recover = all {
    state.session == Ended(1),
    state' = { ...state, session: live(1, 1, 2) }
  }
  action report = {
    nondet holds = Set(false, true).oneOf()
    nondet risk = Set(Minor, Major).oneOf()
    nondet source = Set((1, 1), (1, 2), (2, 2), (2, 3)).oneOf()
    // The report belongs to this review's child and comes from the live host lifetime.
    val belongs = source._2 == state.child and source._1 == state.reviewLifetime
    val served = current(state.session, 1, source._1)
    val fresh = belongs and served
    val accepted = fresh or not(liveGuard) or not(servedGuard)
    val nextProposal = if (accepted) proposalFacts(state.proposal, 1, holds, risk) else state.proposal
    all {
      proposalPhase(state.proposal) == ProposalReview(NoPayload), state.child > 0,
      state' = { ...state, proposal: nextProposal, child: if (nextProposal == state.proposal) state.child else 0,
        staleTried: state.staleTried or not(fresh),
        reviewLive: if (nextProposal == state.proposal) state.reviewLive else fresh,
        returnedOnce: state.returnedOnce or (nextProposal != state.proposal and not(holds)) }
    }
  }
  action acceptDraft = {
    nondet actor = Set(1, 9).oneOf()
    val nextProposal = ownerChoice(state.proposal, actor, 9, 1, Accept)
    state' = { ...state, proposal: nextProposal,
      acceptedEarly: state.acceptedEarly or (nextProposal != state.proposal and not(state.reviewLive)) }
  }
  action step = any { submitDraft, openFreshChild, exit, recover, report, acceptDraft, state' = state }
  val Safety = not(state.acceptedEarly) and
    ((owed(proposalLine, proposalPhase(state.proposal)) == Owner or proposalPhase(state.proposal) == Accepted(NoPayload)) implies state.reviewLive)
  val Success = state.proposal == Accepted(1) and state.returnedOnce
  val Fault = state.staleTried and current(state.session, 1, 2) and state.proposal == Accepted(1)
}
module workProposalReview {
  import workProposalReviewCase(liveGuard = true, servedGuard = true).* from "./workProposalReview"
}
module workProposalReviewMutant {
  import workProposalReviewCase(liveGuard = false, servedGuard = true).* from "./workProposalReview"
}
