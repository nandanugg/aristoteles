// An owner acceptance on an older basis is refused; so is another actor's acceptance
// and a take-as-is with no retained result.
//
// After a send-back the proposal is WaitingForOwner(2). An acceptance that read draft 1
// (`basisGuard`) is refused; without the guard it applies the stale read and the version
// moves on an older basis. The actor and take-as-is refusals are structural: `ownerChoice`
// and the retained check never produce a competing acceptance.
//
// The one-retry rule is its own claim in `fixOwnerRetry`. This check keeps `retryGuard`
// at its faithful value so its one mutant certifies only the stale basis.
module fixOwnerChoiceCase {
  import lines.* from "../lines"
  type Resolution = Unresolved | SentAgain | Taken | Dropped
  type Missed = Unassessed | StaffMiss | GuidanceMiss | MovingArtifact
  const basisGuard: bool
  const retryGuard: bool
  var state: {
    phase: Resolution, missed: Missed, retained: bool, retries: int, proposal: Proposal,
    declinedRetry: bool, badBasis: bool
  }
  action init = {
    nondet retained = Set(false, true).oneOf()
    state' = { phase: Unresolved, missed: Unassessed, retained: retained, retries: 0,
      proposal: Removed, declinedRetry: false, badBasis: false }
  }
  action assess = {
    nondet missed = Set(StaffMiss, GuidanceMiss, MovingArtifact).oneOf()
    all { state.phase == Unresolved, state.retained, state.missed == Unassessed,
      state' = { ...state, missed: missed } }
  }
  def retryCause(missed: Missed): bool = missed == StaffMiss or missed == MovingArtifact
  action tryAgain = all {
    state.phase == Unresolved, retryCause(state.missed), state.proposal == Removed,
    state' = if (state.retries == 0 or not(retryGuard)) { ...state, phase: SentAgain, retries: state.retries + 1 }
      else { ...state, declinedRetry: true }
  }
  action raiseAgain = all {
    state.phase == SentAgain, state.proposal == Removed,
    state' = { ...state, phase: Unresolved, missed: Unassessed }
  }
  action submitFirst = all {
    state.phase == Unresolved, state.proposal == Removed,
    state.missed == GuidanceMiss or (retryCause(state.missed) and state.retries == 1),
    state' = { ...state, proposal: submit(Drafting(1)) }
  }
  action resubmit = all { state.proposal == Drafting(2),
    state' = { ...state, proposal: submit(state.proposal) } }
  action review = {
    val proposal = proposalFacts(reviewProposal(state.proposal, 1), 1, true, false)
    all { proposal != state.proposal, state' = { ...state, proposal: proposal } }
  }
  action sendBack = all { state.proposal == WaitingForOwner(1),
    state' = { ...state, proposal: ownerChoice(state.proposal, 9, 9, 1, SendBack) } }
  action accept = {
    val current = if (state.proposal == WaitingForOwner(2)) 2 else 1
    nondet actor = Set(8, 9).oneOf()
    nondet read = 1.to(current).oneOf()
    val proposal = ownerChoice(state.proposal, actor, 9, if (basisGuard) read else current, Accept)
    all { state.phase == Unresolved,
      state' = if (proposal != state.proposal) { ...state, phase: SentAgain,
        proposal: proposal, badBasis: read != current } else state }
  }
  action takeAsIs = {
    nondet actor = Set(8, 9).oneOf()
    all { state.phase == Unresolved,
      state' = if (actor == 9 and state.retained) { ...state, phase: Taken, proposal: Removed } else state }
  }
  action drop = {
    nondet actor = Set(8, 9).oneOf()
    all { state.phase == Unresolved,
      state' = if (actor == 9) { ...state, phase: Dropped, proposal: Removed } else state }
  }
  action step = any { assess, tryAgain, raiseAgain, submitFirst, resubmit, review, sendBack,
    accept, takeAsIs, drop, state' = state }
  val Safety = state.retries <= 1 and not(state.badBasis) and (state.phase == Taken implies state.retained)
  val Success = state.phase == SentAgain and state.missed == GuidanceMiss and state.proposal == Accepted(2)
  val Fault = state.declinedRetry and state.proposal == WaitingForOwner(1) and state.missed == MovingArtifact
}
module fixOwnerChoice {
  import fixOwnerChoiceCase(basisGuard = true, retryGuard = true).* from "./fixOwnerChoice"
}
module fixOwnerChoiceMutant {
  import fixOwnerChoiceCase(basisGuard = false, retryGuard = true).* from "./fixOwnerChoice"
}
