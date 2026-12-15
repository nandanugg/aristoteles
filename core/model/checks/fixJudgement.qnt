// A change's judged size routes its fresh review: Minor accepts on review when it holds,
// while Major waits for the owner and never auto-accepts. Once the owner sends back a
// Major change, its next review must be Major: the size may only go up.
//
// The owner may send back version 1, and version 2 is the last: the bound keeps the model
// finite. The one guard is `noDowngrade`; without it a returned Major change is resubmitted
// Minor, its review accepts, and Safety fails.
module fixJudgementCase {
  import lines.* from "../lines"
  const noDowngrade: bool
  var state: {
    proposal: Proposal, major: bool, sentBack: bool, ownerAccepted: bool
  }
  action init = state' = { proposal: Drafting(1), major: false, sentBack: false,
    ownerAccepted: false }
  // A submit carries the judged size; a Major or returned proposal refuses Minor.
  action submitDraft = {
    nondet minor = Set(false, true).oneOf()
    match state.proposal {
      | Drafting(_) => {
          val staysMajor = state.major or state.sentBack
          all {
            if (noDowngrade and staysMajor and minor) state' = state
            else state' = { proposal: submit(state.proposal),
              major: if (noDowngrade) state.major or not(minor) else not(minor),
              sentBack: state.sentBack, ownerAccepted: state.ownerAccepted }
          }
        }
      | _ => all { false, state' = state }
    }
  }
  // The fresh review holds: Minor accepts on review, Major waits for the owner.
  action hold = {
    val held = proposalFacts(reviewProposal(state.proposal, 1), 1, true,
      if (state.major) Major else Minor)
    all {
      held != state.proposal,
      state' = { proposal: held, major: state.major, sentBack: state.sentBack,
        ownerAccepted: state.ownerAccepted }
    }
  }
  // The owner sends back version 1; version 2 is the last.
  action ownerSendBack = match state.proposal {
    | WaitingForOwner(n) => all {
        n == 1,
        state' = { proposal: ownerChoice(state.proposal, 1, 1, n, SendBack),
          major: state.major, sentBack: true, ownerAccepted: state.ownerAccepted }
      }
    | _ => all { false, state' = state }
  }
  action ownerAccept = match state.proposal {
    | WaitingForOwner(n) => all {
        state' = { proposal: ownerChoice(state.proposal, 1, 1, n, Accept),
          major: state.major, sentBack: state.sentBack, ownerAccepted: true }
      }
    | _ => all { false, state' = state }
  }
  action step = any { submitDraft, hold, ownerSendBack, ownerAccept, state' = state }
  // Only Major reaches the owner; Major and returned Major proposals never auto-accept.
  val Safety = all {
    proposalPhase(state.proposal) == WaitingForOwner(NoPayload)
      implies (state.major and not(state.ownerAccepted)),
    (state.major and proposalPhase(state.proposal) == Accepted(NoPayload))
      implies state.ownerAccepted,
    (proposalPhase(state.proposal) == Accepted(NoPayload) and not(state.ownerAccepted))
      implies (not(state.major) and not(state.sentBack))
  }
  // A Minor change auto-accepted on review, with no owner wait.
  val Success = proposalPhase(state.proposal) == Accepted(NoPayload) and
    not(state.major) and not(state.sentBack) and not(state.ownerAccepted)
  // A Major change the owner sent back, resubmitted Major and owner-accepted.
  val Fault = state.sentBack and state.major and
    proposalPhase(state.proposal) == Accepted(NoPayload) and state.ownerAccepted
}
module fixJudgement {
  import fixJudgementCase(noDowngrade = true).* from "./fixJudgement"
}
module fixJudgementMutant {
  import fixJudgementCase(noDowngrade = false).* from "./fixJudgement"
}
