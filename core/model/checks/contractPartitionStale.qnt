// A contract proposal advances on submit or review only while its pinned partition basis
// matches the parent's current partition. Replacing the partition with `redistribute`
// makes earlier drafts and in-flight reviews stale: `submit` is refused and leaves the
// proposal `Drafting`, and `review` is refused and leaves the proposal `Reviewing`.
//
// `checksBasis` is the guard checked at submit and review; the mutant omits it.
module contractPartitionStaleCase {
  import lines.* from "../lines"
  const checksBasis: bool
  type Slot = First | Second
  type Refusal = StaleSubmit | StaleReview
  var state: {
    partition: int, proposals: Slot -> Proposal,
    submittedOn: Slot -> int, acceptedOn: Slot -> int, refused: Set[Refusal],
  }
  action init = state' = {
    partition: 1, proposals: Map(), submittedOn: Map(), acceptedOn: Map(), refused: Set(),
  }
  def open: bool = state.proposals.keys().forall(slot =>
    match state.proposals.get(slot) { | Accepted(_) => false | _ => true })
  action draft = {
    nondet slot = Set(First, Second).oneOf()
    all {
      open, not(state.proposals.keys().contains(slot)),
      state' = { ...state, proposals: state.proposals.put(slot, Drafting(state.partition)) },
    }
  }
  action submitContract = {
    nondet slot = Set(First, Second).oneOf()
    all {
      open, state.proposals.keys().contains(slot),
      match state.proposals.get(slot) {
        | Drafting(basis) =>
          if (not(checksBasis) or basis == state.partition)
            state' = { ...state,
              proposals: state.proposals.put(slot, reviewProposal(submit(Drafting(basis)), 1)),
              submittedOn: state.submittedOn.put(slot, state.partition) }
          else state' = { ...state, refused: state.refused.union(Set(StaleSubmit)) }
        | _ => all { false, state' = state }
      },
    }
  }
  action reviewContract = {
    nondet slot = Set(First, Second).oneOf()
    all {
      open, state.proposals.keys().contains(slot),
      match state.proposals.get(slot) {
        | ProposalReview(r) =>
          if (not(checksBasis) or r.draft == state.partition)
            state' = { ...state,
              proposals: state.proposals.put(slot, proposalFacts(ProposalReview(r), 1, true, Minor)),
              acceptedOn: state.acceptedOn.put(slot, state.partition) }
          else state' = { ...state, refused: state.refused.union(Set(StaleReview)) }
        | _ => all { false, state' = state }
      },
    }
  }
  action redistribute = all { open, state.partition == 1, state' = { ...state, partition: 2 } }
  action step = any { draft, submitContract, reviewContract, redistribute, state' = state }
  // No contract proposal advances on submit or review after the parent's partition moved past its basis.
  val Safety = state.proposals.keys().forall(slot =>
    match state.proposals.get(slot) {
      | ProposalReview(r) => state.submittedOn.get(slot) == r.draft
      | Accepted(basis) => state.submittedOn.get(slot) == basis and state.acceptedOn.get(slot) == basis
      | _ => true
    })
  val Success = state.partition == 1 and state.refused == Set() and
    state.proposals.keys().exists(slot => state.proposals.get(slot) == Accepted(1))
  val Fault = state.partition == 2 and Set(StaleSubmit, StaleReview).subseteq(state.refused) and
    state.proposals.keys().exists(slot => state.proposals.get(slot) == Drafting(1)) and
    state.proposals.keys().exists(slot => state.proposals.get(slot) == ProposalReview({ draft: 1, review: By(1) }))
}
module contractPartitionStale {
  import contractPartitionStaleCase(checksBasis = true).* from "./contractPartitionStale"
}
module contractPartitionStaleMutant {
  import contractPartitionStaleCase(checksBasis = false).* from "./contractPartitionStale"
}
