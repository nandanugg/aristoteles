// Waiting reviews with one guidance parent share a group at the oldest member's entry.
module hostFifoGroupingCase {
  import hostQueue.* from "../host-queue"

  // grouped: a waiting review queues at its group's entry (the ruling). False keeps arrival order.
  const grouped: bool

  type Review = | Waiting | Running
  pure val first = 1
  pure val unrelated = 2
  pure val second = 3
  pure val reviews = Set(first, unrelated, second)

  // The queue derived from the waiting reviews: the group keeps the oldest member's entry.
  pure def waitOrder(review: int -> Review, arrived: Set[int]): List[int] = {
    val waiting = List(first, unrelated, second).select(id =>
      arrived.contains(id) and review.get(id) == Waiting)
    if (not(grouped)) waiting
    else {
      val members = waiting.select(id => id == first or id == second)
      val rest = waiting.select(id => id == unrelated)
      val at = if (arrived.contains(first)) first else if (arrived.contains(second)) second else 99
      if (at < unrelated) members.concat(rest) else rest.concat(members)
    }
  }

  var state: {
    queue: List[int], review: int -> Review, arrived: Set[int], started: List[int], triedJump: bool
  }

  action init = state' = {
    queue: [],
    review: Map(first -> Waiting, unrelated -> Waiting, second -> Waiting),
    arrived: Set(), started: [], triedJump: false
  }

  action arrive = {
    nondet id = reviews.oneOf()
    all {
      id == state.arrived.size() + 1,
      state' = { ...state, arrived: state.arrived.union(Set(id)),
        queue: waitOrder(state.review, state.arrived.union(Set(id))) }
    }
  }

  action dispatch = {
    nondet id = reviews.oneOf()
    val due = if (state.queue.length() > 0) state.queue.nth(0) else -1
    all {
      state.arrived == reviews,
      state.review.get(id) == Waiting,
      if (id == due)
        state' = { ...state,
          review: state.review.set(id, Running),
          queue: waitOrder(state.review.set(id, Running), state.arrived),
          started: state.started.append(id) }
      else state' = { ...state, triedJump: true }
    }
  }

  action step = any { arrive, dispatch, state' = state }

  // The group's later member opens before the unrelated review; no review opens twice.
  val Safety = unique(state.started) and
    precedes(state.started, first, second) and precedes(state.started, second, unrelated)

  // Every review opened in the grouped order with the queue drained.
  val Success = state.started.length() == 3 and state.queue.length() == 0 and
    state.started[1] == second and state.started[2] == unrelated

  // The refused attempt: opening a review that is not the head of the grouped queue.
  val Fault = state.triedJump
}

module hostFifoGrouping {
  import hostFifoGroupingCase(grouped = true).* from "./hostFifoGrouping"
}

// Arrival order only: the unrelated review opens between the two group members.
module hostFifoGroupingMutant {
  import hostFifoGroupingCase(grouped = false).* from "./hostFifoGrouping"
}
