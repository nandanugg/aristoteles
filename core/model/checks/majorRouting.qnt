// A held change's judged size routes its fresh review: a Minor change is accepted by
// that review with no owner step, while a Major change waits for the owner and never
// auto-accepts. Only a Major review reaches WaitingForOwner; any acceptance of a Major
// change is the owner's own.
//
// The one guard is `majorGuard`: without it the review routes every held change as Minor,
// so a Major change auto-accepts and Safety fails.
module majorRoutingCase {
  import lines.* from "../lines"
  const majorGuard: bool
  var state: { proposal: Proposal, risk: Risk, ownerAccepted: bool }
  action init = state' = { proposal: Drafting(1), risk: Minor, ownerAccepted: false }
  action submitDraft = {
    nondet chosen = Set(Minor, Major).oneOf()
    match state.proposal {
      | Drafting(_) => all {
          state' = { proposal: submit(state.proposal), risk: chosen, ownerAccepted: false }
        }
      | _ => all { false, state' = state }
    }
  }
  action hold = {
    val judged = if (majorGuard) state.risk else Minor
    val held = proposalFacts(reviewProposal(state.proposal, 1), 1, true, judged)
    all {
      held != state.proposal,
      state' = { proposal: held, risk: state.risk, ownerAccepted: state.ownerAccepted }
    }
  }
  action ownerAccept = match state.proposal {
    | WaitingForOwner(n) => all {
        state' = { proposal: ownerChoice(state.proposal, 1, 1, n, Accept),
          risk: state.risk, ownerAccepted: true }
      }
    | _ => all { false, state' = state }
  }
  action step = any { submitDraft, hold, ownerAccept, state' = state }
  val Safety = all {
    proposalPhase(state.proposal) == WaitingForOwner(NoPayload)
      implies (state.risk == Major and not(state.ownerAccepted)),
    (state.risk == Major and proposalPhase(state.proposal) == Accepted(NoPayload))
      implies state.ownerAccepted
  }
  // A Minor change auto-accepted on review with no owner wait.
  val Success = state.risk == Minor and
    proposalPhase(state.proposal) == Accepted(NoPayload) and not(state.ownerAccepted)
  // A Major change waited for the owner and the owner accepted it.
  val Fault = state.risk == Major and state.ownerAccepted and
    proposalPhase(state.proposal) == Accepted(NoPayload)
}
module majorRouting {
  import majorRoutingCase(majorGuard = true).* from "./majorRouting"
}
module majorRoutingMutant {
  import majorRoutingCase(majorGuard = false).* from "./majorRouting"
}
