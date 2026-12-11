// The Pipeline judges each guidance fix Direct or Risky. A Direct fix is accepted by its
// fresh review when the review holds; a Risky fix goes to the owner. The review may always
// send a wrong judgement back.
//
// This claim is the judgement's one guard: `directGuard` accepts a Direct hold. Without it a
// Direct fix waits for the owner, so the mutant's Safety fails. A Risky hold never accepts
// structurally.
module fixJudgementCase {
  import lines.* from "../lines"
  const directGuard: bool
  var state: {
    proposal: Proposal, direct: bool, waited: bool, accepted: bool
  }
  action init = {
    nondet direct = Set(false, true).oneOf()
    state' = { proposal: Drafting(1), direct: direct, waited: false, accepted: false }
  }
  action submitDraft = all {
    state.proposal == Drafting(1),
    state' = { ...state, proposal: submit(state.proposal) }
  }
  action hold = {
    val held = proposalFacts(reviewProposal(state.proposal, 1), 1, true,
      directGuard and state.direct)
    all {
      held != state.proposal,
      state' = { ...state, proposal: held,
        waited: state.waited or held == WaitingForOwner(1),
        accepted: state.accepted or held == Accepted(1) }
    }
  }
  action sendBack = all {
    proposalPhase(state.proposal) == ProposalReview(NoPayload),
    state' = { ...state, proposal: proposalFacts(reviewProposal(state.proposal, 1), 1, false, false) }
  }
  action step = any { submitDraft, hold, sendBack, state' = state }
  // A Direct fix never waits for the owner; a Risky fix is never accepted by the review.
  val Safety = (state.direct implies not(state.waited)) and
    (not(state.direct) implies not(state.accepted))
  // The Direct fix is accepted by its review, with no owner wait.
  val Success = state.direct and state.proposal == Accepted(1) and not(state.waited)
  // The Risky fix waits for the owner and its review never accepted it.
  val Fault = not(state.direct) and state.proposal == WaitingForOwner(1) and not(state.accepted)
}
module fixJudgement {
  import fixJudgementCase(directGuard = true).* from "./fixJudgement"
}
module fixJudgementMutant {
  import fixJudgementCase(directGuard = false).* from "./fixJudgement"
}
