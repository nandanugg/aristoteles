// A change's judged size routes its fresh review: a Minor change is accepted on the
// review when it holds, while a Major change waits for the owner and never auto-accepts.
// Only a Major review reaches WaitingForOwner.
//
// `majorGuard` is the one guard: without it the review routes every held change as Minor,
// so a Major change auto-accepts and Safety fails.
module fixJudgementCase {
  import lines.* from "../lines"
  const majorGuard: bool
  var state: {
    proposal: Proposal, risk: Risk, minorAccepted: bool, majorWaited: bool,
    ownerAccepted: bool
  }
  action init = state' = { proposal: Drafting(1), risk: Minor, minorAccepted: false,
    majorWaited: false, ownerAccepted: false }
  action submitDraft = {
    nondet chosen = Set(Minor, Major).oneOf()
    match state.proposal {
      | Drafting(_) => all {
          state' = { ...state, proposal: submit(state.proposal), risk: chosen,
            ownerAccepted: false }
        }
      | _ => all { false, state' = state }
    }
  }
  action hold = {
    val judged = if (majorGuard) state.risk else Minor
    val held = proposalFacts(reviewProposal(state.proposal, 1), 1, true, judged)
    all {
      held != state.proposal,
      state' = { ...state, proposal: held,
        minorAccepted: state.minorAccepted or
          (proposalPhase(held) == Accepted(NoPayload) and state.risk == Minor),
        majorWaited: state.majorWaited or proposalPhase(held) == WaitingForOwner(NoPayload) }
    }
  }
  action ownerAccept = match state.proposal {
    | WaitingForOwner(n) => all {
        state' = { ...state, proposal: ownerChoice(state.proposal, 1, 1, n, Accept),
          ownerAccepted: true }
      }
    | _ => all { false, state' = state }
  }
  action reset = all {
    proposalPhase(state.proposal) == Accepted(NoPayload),
    state' = { ...state, proposal: Drafting(1), risk: Minor, ownerAccepted: false }
  }
  action step = any { submitDraft, hold, ownerAccept, reset, state' = state }
  // Only a Major review reaches the owner, and a Major change never auto-accepts: any
  // acceptance of a Major change is the owner's own.
  val Safety = all {
    proposalPhase(state.proposal) == WaitingForOwner(NoPayload)
      implies (state.risk == Major and not(state.ownerAccepted)),
    (state.risk == Major and proposalPhase(state.proposal) == Accepted(NoPayload))
      implies state.ownerAccepted
  }
  // A Minor change auto-accepted on review and a Major change reached the owner.
  val Success = state.minorAccepted and state.majorWaited
  // A Major change waited for the owner and the owner accepted it.
  val Fault = state.majorWaited and state.ownerAccepted and
    proposalPhase(state.proposal) == Accepted(NoPayload)
}
module fixJudgement {
  import fixJudgementCase(majorGuard = true).* from "./fixJudgement"
}
module fixJudgementMutant {
  import fixJudgementCase(majorGuard = false).* from "./fixJudgement"
}
