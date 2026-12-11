// B48/B53: one accountable owner makes every coordination decision, and staffing is AI staff
// only. Adding a person to staffing is refused; only the owner performs a coordination act.
// The CLI and page admit the human shell as the owner without recording an identity, so the
// claim that remains checked here is that a person can never serve a workflow role and an AI
// staff can never make the owner's coordination act.
//
// The acts run in order (accept, settings, start, relay, budget, end) so every witness reaches
// all of them. `aiOnly` is the staffing guard this check's mutant certifies: without it a
// person can be staffed and Safety fails. The staff refusal is structural: `otherAct` never
// produces an accepted coordination act.
module singleOwnerCase {
  const aiOnly: bool
  type Actor = Owner | Staff | Person
  type Act = Accept | Settings | Start | Relay | Budget | End
  pure def actAt(n: int): Act =
    if (n == 0) Accept
    else if (n == 1) Settings
    else if (n == 2) Start
    else if (n == 3) Relay
    else if (n == 4) Budget
    else End
  var state: {
    staffed: Actor, done: int, refused: Set[int],
  }
  action init = state' = {
    staffed: Owner, done: 0, refused: Set(),
  }
  // Opening/staffing admits AI staff only: a person cannot serve a workflow role.
  action staff = {
    nondet person = Set(Owner, Person).oneOf()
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
    state' = { ...state, done: state.done + 1 },
  }
  // AI staff cannot take the owner's coordination act.
  action otherAct = all {
    state.done < 6,
    state' = { ...state, refused: state.refused.union(Set(2)) },
  }
  action step = any { staff, ownerAct, otherAct, state' = state }
  // One owner: no person is staffed, and every coordination act is the owner's.
  val Safety = state.staffed == Owner
  // The owner completed every coordination act, no refusal.
  val Success = all {
    state.staffed == Owner, state.done == 6, state.refused.size() == 0,
  }
  // AI staff and a person in staffing were refused; the owner finished.
  val Fault = all {
    Set(2, 3).subseteq(state.refused), state.done == 6, state.staffed == Owner,
  }
}
module singleOwner {
  import singleOwnerCase(aiOnly = true).* from "./singleOwner"
}
module singleOwnerMutant {
  import singleOwnerCase(aiOnly = false).* from "./singleOwner"
}
