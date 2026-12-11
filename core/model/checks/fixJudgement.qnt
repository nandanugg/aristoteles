// The Pipeline judges each guidance fix Direct or Risky. A Direct fix is accepted by its
// fresh review when the review holds; a Risky fix goes to the owner. The risk may only go up:
// a fix the owner sent back, or one already judged Risky, cannot be resubmitted Direct.
//
// The fix has at most two versions: the owner may send back version 1, and version 2 is the
// last. That bound keeps the model finite. The one guard is `noDowngrade`: without it the
// Pipeline resubmits a returned Risky fix as Direct, its review accepts, and Safety fails.
module fixJudgementCase {
  import lines.* from "../lines"
  const noDowngrade: bool
  var state: {
    proposal: Proposal, risky: bool, sentBack: bool, ownerAccepted: bool
  }
  action init = state' = { proposal: Drafting(1), risky: false, sentBack: false,
    ownerAccepted: false }
  // A submit carries the new judgement. Once the fix has been Risky or the owner returned
  // it, a Direct judgement is refused; with the mutant it downgrades the stored risk.
  action submitDraft = {
    nondet direct = Set(false, true).oneOf()
    match state.proposal {
      | Drafting(_) => {
          val staysRisky = state.risky or state.sentBack
          all {
            if (noDowngrade and staysRisky and direct) state' = state
            else state' = { ...state, proposal: submit(state.proposal),
              risky: if (noDowngrade) state.risky or not(direct) else not(direct) }
          }
        }
      | _ => all { false, state' = state }
    }
  }
  // The fresh review holds: it accepts a Direct fix and sends a Risky one to the owner.
  action hold = {
    val held = proposalFacts(reviewProposal(state.proposal, 1), 1, true, not(state.risky))
    all {
      held != state.proposal,
      state' = { ...state, proposal: held }
    }
  }
  // The owner sends back version 1; version 2 is the last, so no further resubmit.
  action ownerSendBack = match state.proposal {
    | WaitingForOwner(n) => all {
        n == 1,
        state' = { ...state, proposal: ownerChoice(state.proposal, 1, 1, n, SendBack),
          sentBack: true }
      }
    | _ => all { false, state' = state }
  }
  action ownerAccept = match state.proposal {
    | WaitingForOwner(n) => all {
        state' = { ...state, proposal: ownerChoice(state.proposal, 1, 1, n, Accept),
          ownerAccepted: true }
      }
    | _ => all { false, state' = state }
  }
  action step = any { submitDraft, hold, ownerSendBack, ownerAccept, state' = state }
  // A fix the owner sent back, or one judged Risky, never reaches Accepted without the owner.
  val Safety = (proposalPhase(state.proposal) == Accepted(NoPayload) and
    not(state.ownerAccepted)) implies (not(state.risky) and not(state.sentBack))
  // The Direct fix is accepted by its review, with no owner wait.
  val Success = proposalPhase(state.proposal) == Accepted(NoPayload) and
    not(state.risky) and not(state.ownerAccepted)
  // The owner sent a Risky fix back, the Pipeline resubmitted it Risky, and the owner accepted.
  val Fault = state.sentBack and state.risky and
    proposalPhase(state.proposal) == Accepted(NoPayload) and state.ownerAccepted
}
module fixJudgement {
  import fixJudgementCase(noDowngrade = true).* from "./fixJudgement"
}
module fixJudgementMutant {
  import fixJudgementCase(noDowngrade = false).* from "./fixJudgement"
}
