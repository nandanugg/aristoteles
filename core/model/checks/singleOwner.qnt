// B48/B53: one accountable owner makes every coordination decision, and staffing is AI staff
// only. Adding a person to staffing is refused; only the owner performs a coordination act.
// The CLI and page admit the human shell as the owner without recording an identity, so the
// claim that remains checked here is that a person can never serve a workflow role and AI
// staff can never make the owner's coordination act.
//
// The acts run in order (accept, settings, start, relay, budget, end) so every witness reaches
// all of them. `ownerOnly` is the authorization guard this check's mutant certifies: without
// it AI staff performs a coordination act and Safety fails. `aiOnly` is the staffing guard:
// no person can be staffed; its mutant is `singleOwnerStaffingMutant`.
module singleOwnerCase {
  const aiOnly: bool
  const ownerOnly: bool
  type Actor = Owner | Staff
  type Act = Accept | Settings | Start | Relay | Budget | End
  pure def actAt(n: int): Act =
    if (n == 0) Accept
    else if (n == 1) Settings
    else if (n == 2) Start
    else if (n == 3) Relay
    else if (n == 4) Budget
    else End
  var state: {
    staffed: Actor, done: int, actors: Set[Actor], refused: Set[int],
  }
  action init = state' = {
    staffed: Owner, done: 0, actors: Set(), refused: Set(),
  }
  // Opening/staffing admits AI staff only: a person cannot serve a workflow role.
  action staff = {
    nondet person = Set(Owner, Staff).oneOf()
    all {
      state.done < 6,
      state.staffed == Owner,
      state' = if (aiOnly) { ...state, refused: state.refused.union(Set(3)) }
        else { ...state, staffed: person },
    }
  }
  // The owner makes the next coordination act: proposal accept, settings change,
  // start, wide relay, budget decision, end.
  action ownerAct = all {
    state.done < 6,
    state' = { ...state, done: state.done + 1, actors: state.actors.union(Set(Owner)) },
  }
  // AI staff cannot take the owner's coordination act.
  action otherAct = all {
    state.done < 6,
    state' = if (ownerOnly) { ...state, refused: state.refused.union(Set(2)) }
      else { ...state, done: state.done + 1, actors: state.actors.union(Set(Staff)) },
  }
  action step = any { staff, ownerAct, otherAct, state' = state }
  // One owner: no person is staffed, and every coordination act is the owner's.
  val Safety = state.staffed == Owner and state.actors.forall(actor => actor == Owner)
  // The owner completed every coordination act, no refusal.
  val Success = all {
    state.staffed == Owner, state.done == 6, state.actors == Set(Owner), state.refused.size() == 0,
  }
  // AI staff and a person in staffing were refused; the owner finished.
  val Fault = all {
    Set(2, 3).subseteq(state.refused), state.done == 6, state.staffed == Owner,
    state.actors == Set(Owner),
  }
}
module singleOwner {
  import singleOwnerCase(aiOnly = true, ownerOnly = true).* from "./singleOwner"
}
module singleOwnerMutant {
  import singleOwnerCase(aiOnly = true, ownerOnly = false).* from "./singleOwner"
}
module singleOwnerStaffingMutant {
  import singleOwnerCase(aiOnly = false, ownerOnly = true).* from "./singleOwner"
}
