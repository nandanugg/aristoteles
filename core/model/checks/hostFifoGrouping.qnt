// A grouped dispatch is one act: the head opens every waiting member of its guidance
// group under the group's oldest queue entry, before an unrelated later review.
module hostFifoGroupingCase {
  import hostQueue.* from "../host-queue"
  // batched: the head opens the whole group. ordered: the group keeps its oldest member's
  // entry, so its later member comes before a review that arrived between them.
  const batched: bool
  const ordered: bool
  type Review = | Waiting | Running | Reviewed
  pure val first = 1
  pure val second = 3
  pure val unrelated = 2
  pure val members = Set(first, second)
  pure val start = Map(first -> Waiting, second -> Waiting, unrelated -> Waiting)
  // The two members share a guidance group; the unrelated review stands alone.
  pure def groupOf(id: int): int = if (members.contains(id)) 1 else 10 + id
  // Waiting reviews in queue order. A group keeps its oldest member's entry (ordered) or
  // its newest member's entry (not ordered).
  pure def waitOrder(review: int -> Review): List[int] = {
    val order = if (ordered) List(first, second, unrelated) else List(unrelated, first, second)
    order.select(id => review.get(id) == Waiting)
  }
  var state: { queue: List[int], review: int -> Review, started: List[int], triedJump: bool }
  action init = state' = {
    queue: waitOrder(start), review: start, started: [], triedJump: false
  }
  // Opening the grouped queue's head opens every waiting member in one act; any other
  // attempt is a jump and changes nothing.
  action dispatch = {
    nondet id = Set(first, second, unrelated).oneOf()
    val due = if (state.queue.length() > 0) groupOf(state.queue.nth(0)) else -1
    all {
      state.review.get(id) == Waiting,
      if (groupOf(id) == due)
        if (batched and members.contains(id))
          state' = { ...state, review: state.review.set(first, Running).set(second, Running),
            queue: waitOrder(state.review.set(first, Running).set(second, Running)),
            started: state.started.append(first) }
        else state' = { ...state, review: state.review.set(id, Running),
          queue: waitOrder(state.review.set(id, Running)), started: state.started.append(id) }
      else state' = { ...state, triedJump: true }
    }
  }
  action step = any { dispatch, state' = state }
  // A group opens once, at its oldest entry, and its later member opens before the
  // unrelated review that arrived between them.
  val groupOnce = state.started.indices().forall(i => state.started.indices().forall(j =>
    i == j or groupOf(state.started[i]) != groupOf(state.started[j])))
  val Safety = groupOnce and precedes(state.started, first, unrelated)
  // The group opened once in the grouped order.
  val Success = state.started.length() == 1 and groupOf(state.started[0]) == 1
  // The refused attempt: opening a review that is not the head of the grouped queue.
  val Fault = state.triedJump
}
module hostFifoGrouping {
  import hostFifoGroupingCase(batched = true, ordered = true).* from "./hostFifoGrouping"
}
// One member at a time: the second opens separately, after the unrelated review.
module hostFifoGroupingMutant {
  import hostFifoGroupingCase(batched = false, ordered = true).* from "./hostFifoGrouping"
}
