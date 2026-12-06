// B48/B51: one accountable owner makes every coordination decision, and nobody
// other than that owner can access the project. A second or non-owner Human in
// opening/staffing is refused; only the owner performs a coordination act or the
// workflow review.
//
// The acts run in order (accept, settings, start, relay, budget, end) so every
// witness reaches all of them. `ownerOnly` is the authorization guard this check's
// mutant certifies: without it another Human performs a coordination act and Safety
// fails. `oneOwner` is the staffing guard: the plan admits one person, the owner.
module singleOwnerCase {
  const ownerOnly: bool
  const oneOwner: bool
  type Actor = Owner | OtherHuman | Staff
  type Act = Accept | Settings | Start | Relay | Budget | End
  pure def actAt(n: int): Act =
    if (n == 0) Accept
    else if (n == 1) Settings
    else if (n == 2) Start
    else if (n == 3) Relay
    else if (n == 4) Budget
    else End
  var state: {
    staffed: Actor, done: int, actors: Set[Actor], reviewed: bool, refused: Set[int],
  }
  action init = state' = {
    staffed: Owner, done: 0, actors: Set(), reviewed: false, refused: Set(),
  }
  // Opening/staffing: only the owner may serve a Human workflow role.
  action staff = {
    nondet person = Set(Owner, OtherHuman).oneOf()
    all {
      state.done < 6,
      state.staffed == Owner,
      state' = if (person == Owner or not(oneOwner)) { ...state, staffed: person }
        else { ...state, refused: state.refused.union(Set(3)) },
    }
  }
  // The owner makes the next coordination act: proposal accept, settings change,
  // start, wide relay, budget decision, end.
  action ownerAct = all {
    state.done < 6,
    state' = { ...state, done: state.done + 1, actors: state.actors.union(Set(Owner)) },
  }
  // Someone else tries the same act. Without the guard, another Human takes it.
  action otherAct = {
    nondet actor = Set(OtherHuman, Staff).oneOf()
    val allowed = not(ownerOnly) and actor == OtherHuman
    all {
      state.done < 6,
      state' = if (allowed) { ...state, done: state.done + 1,
          actors: state.actors.union(Set(actor)) }
        else { ...state, refused: state.refused.union(Set(if (actor == OtherHuman) 1 else 2)) },
    }
  }
  // The owner serves the workflow review of a Human-served stage after work starts.
  action review = all {
    state.done >= 3, state.done < 6, not(state.reviewed),
    state' = { ...state, reviewed: true },
  }
  action step = any { staff, ownerAct, otherAct, review, state' = state }
  // One owner: every admitted Human is the owner, and every act was the owner's.
  val Safety = state.staffed == Owner and state.actors.forall(actor => actor == Owner)
  // The owner completed every coordination act and the workflow review, no refusal.
  val Success = all {
    state.staffed == Owner, state.done == 6, state.reviewed, state.refused.size() == 0,
  }
  // Another Human, AI staff and a second Human in staffing were refused; the owner finished.
  val Fault = all {
    Set(1, 2, 3).subseteq(state.refused), state.done == 6,
    state.actors == Set(Owner), state.reviewed,
  }
}
module singleOwner {
  import singleOwnerCase(ownerOnly = true, oneOwner = true).* from "./singleOwner"
}
module singleOwnerMutant {
  import singleOwnerCase(ownerOnly = false, oneOwner = true).* from "./singleOwner"
}
