// One fresh review serves a whole guidance group: dispatch opens every member in one act,
// and each member's fact is filed against that member.
module hostFifoGroupingCase {
  import hostQueue.* from "../host-queue"
  // grouped: a group is one review and files each fact under its own member. False flattens
  // it into one review per member and files the group's fact under the first member.
  const grouped: bool
  type Review = | Waiting | Running | Reviewed
  pure val first = 1
  pure val second = 3
  pure val unrelated = 2
  pure val members = Set(first, second)
  pure val start = Map(first -> Waiting, second -> Waiting, unrelated -> Waiting)
  // The two members share a guidance group; the unrelated review stands alone.
  pure def groupOf(id: int): int = if (members.contains(id)) 1 else 10 + id
  // Waiting reviews in queue order. A group keeps its oldest waiting member's entry.
  pure def waitOrder(review: int -> Review): List[int] = {
    val waiting = List(first, unrelated, second).select(id => review.get(id) == Waiting)
    if (not(grouped)) waiting
    else waiting.select(id => members.contains(id)).concat(waiting.select(id => not(members.contains(id))))
  }
  var state: { queue: List[int], review: int -> Review, started: List[int], factOf: int -> int, triedJump: bool }
  action init = state' = {
    queue: waitOrder(start), review: start, started: [], factOf: Map(), triedJump: false
  }
  // Opening the grouped queue's head opens every waiting member in one act; any other
  // attempt is a jump and changes nothing.
  action dispatch = {
    nondet id = Set(first, second, unrelated).oneOf()
    val due = if (state.queue.length() > 0) groupOf(state.queue.nth(0)) else -1
    all {
      state.review.get(id) == Waiting,
      if (groupOf(id) == due)
        if (grouped and members.contains(id))
          state' = { ...state, review: state.review.set(first, Running).set(second, Running),
            queue: waitOrder(state.review.set(first, Running).set(second, Running)),
            started: state.started.append(first) }
        else state' = { ...state, review: state.review.set(id, Running),
          queue: waitOrder(state.review.set(id, Running)), started: state.started.append(id) }
      else state' = { ...state, triedJump: true }
    }
  }
  // A grouped report files every member's fact under that member; a flattened report files
  // the group's fact under the first member.
  action report = {
    nondet id = Set(first, second, unrelated).oneOf()
    all {
      state.review.get(id) == Running,
      if (grouped and members.contains(id))
        all {
          state.review.get(first) == Running and state.review.get(second) == Running,
          state' = { ...state, review: state.review.set(first, Reviewed).set(second, Reviewed),
            factOf: state.factOf.put(first, first).put(second, second) }
        }
      else state' = { ...state, review: state.review.set(id, Reviewed),
        factOf: state.factOf.put(id, if (members.contains(id) and not(grouped)) first else id) }
    }
  }
  action step = any { dispatch, report, state' = state }
  // A group opens once, its later member opens before the unrelated review, and every filed
  // fact names the member that reported it.
  val groupOnce = state.started.indices().forall(i => state.started.indices().forall(j =>
    i == j or groupOf(state.started[i]) != groupOf(state.started[j])))
  val ownFacts = state.factOf.keys().forall(id => state.factOf.get(id) == id)
  val Safety = groupOnce and ownFacts and precedes(state.started, first, unrelated)
  // The group opened once in the grouped order and both members' facts are filed.
  val Success = state.started.length() == 1 and groupOf(state.started[0]) == 1 and
    state.factOf.keys() == members
  // The refused attempt: opening a review that is not the head of the grouped queue.
  val Fault = state.triedJump
}
module hostFifoGrouping {
  import hostFifoGroupingCase(grouped = true).* from "./hostFifoGrouping"
}
// Arrival order only: each member is its own review and the group's fact lands on the first.
module hostFifoGroupingMutant {
  import hostFifoGroupingCase(grouped = false).* from "./hostFifoGrouping"
}
