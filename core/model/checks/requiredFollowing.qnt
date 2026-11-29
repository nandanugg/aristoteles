module requiredFollowingCase {
  const exact: bool
  // A terminal part and a confirmed close both make a parent ready.
  type Cause = Partition | Ended | LastPart | Close
  type Event = OpenLeft | OpenRight | Restart | Release | ReleaseProposal | CloseParent | Collect | PrepareReview | Wrong
  type Delivery = Full | Short | Extra | Swapped | Substituted
  type Refusal = Refused(Delivery)
  var state: { cause: Cause, applied: List[Event], accepted: bool, refused: Set[Refusal] }

  pure def required(cause: Cause): List[Event] = match cause {
    | Partition => [OpenLeft, OpenRight]
    | Ended => [Restart, Release, ReleaseProposal]
    | LastPart => [Collect, PrepareReview]
    | Close => [CloseParent, Collect, PrepareReview]
  }
  action init = {
    nondet cause = Set(Partition, Ended, LastPart, Close).oneOf()
    state' = { cause: cause, applied: [], accepted: false, refused: Set() }
  }
  action replay = {
    nondet delivery = Set(Full, Short, Extra, Swapped, Substituted).oneOf()
    val moves = required(state.cause)
    val supplied = match delivery {
      | Full => moves
      | Short => moves.slice(0, 1)
      | Extra => moves.append(moves[0])
      | Swapped => [moves[1], moves[0]].concat(moves.slice(2, moves.length()))
      | Substituted => moves.slice(0, moves.length() - 1).append(Wrong)
    }
    all { not(state.accepted),
      state' = if (supplied == moves or (not(exact) and delivery == Short))
        { ...state, applied: supplied, accepted: true }
      else { ...state, refused: state.refused.union(Set(Refused(delivery))) } }
  }
  action step = any { replay, state' = state }
  val Safety = if (state.accepted) state.applied == required(state.cause) else state.applied == []
  val Success = state.accepted
  val Fault = Set(Refused(Short), Refused(Extra), Refused(Swapped), Refused(Substituted)).subseteq(state.refused)
}
module requiredFollowing { import requiredFollowingCase(exact = true).* from "./requiredFollowing" }
module requiredFollowingMutant { import requiredFollowingCase(exact = false).* from "./requiredFollowing" }
