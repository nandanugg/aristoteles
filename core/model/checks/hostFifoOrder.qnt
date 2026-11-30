// The host's review FIFO is one order: dispatch opens the oldest waiting review.
module hostFifoOrderCase {
  import hostQueue.* from "../host-queue"

  // oldestFirst: only the head may open (the ruling). False lets any waiting review open.
  const oldestFirst: bool

  type Review = | Waiting | Running | Done
  pure val reviews = Set(1, 2, 3)
  pure val slots = 1

  var state: {
    queue: List[int], review: int -> Review, arrived: Set[int],
    started: List[int], running: Set[int], triedJump: bool
  }

  action init = state' = {
    queue: [], review: Map(1 -> Waiting, 2 -> Waiting, 3 -> Waiting),
    arrived: Set(), started: [], running: Set(), triedJump: false
  }

  // The arrivals are the journal order: review 1, then 2, then 3.
  action arrive = {
    nondet id = reviews.oneOf()
    all {
      id == state.arrived.size() + 1,
      state' = { ...state, queue: state.queue.append(id), arrived: state.arrived.union(Set(id)) }
    }
  }

  pure def queueHead(queue: List[int]): int = if (queue.length() > 0) queue.nth(0) else -1

  action dispatch = {
    nondet id = reviews.oneOf()
    val due = if (oldestFirst) queueHead(state.queue) else id
    all {
      state.arrived == reviews,
      state.review.get(id) == Waiting,
      state.running.size() < slots,
      if (id == due)
        state' = { ...state,
          queue: state.queue.select(other => other != id),
          review: state.review.set(id, Running),
          started: state.started.append(id),
          running: state.running.union(Set(id)) }
      else state' = { ...state, triedJump: true }
    }
  }

  action finish = {
    nondet id = reviews.oneOf()
    all {
      state.review.get(id) == Running,
      state' = { ...state, review: state.review.set(id, Done), running: state.running.exclude(Set(id)) }
    }
  }

  action step = any { arrive, dispatch, finish, state' = state }

  // The queue order is the opening order, one slot at a time, no review twice.
  val Safety = unique(state.started) and state.running.size() <= slots and
    precedes(state.started, 1, 2) and precedes(state.started, 2, 3)

  // Every review opened, oldest first, and the queue drained.
  val Success = state.started.length() == 3 and state.queue.length() == 0 and
    state.started[0] == 1 and state.started[1] == 2 and state.started[2] == 3

  // The refused attempt: opening a later waiting review while an earlier one waits.
  val Fault = state.triedJump and not(member(state.started, 1))
}

module hostFifoOrder {
  import hostFifoOrderCase(oldestFirst = true).* from "./hostFifoOrder"
}

// Arrival order only: any waiting review may open, so review 3 jumps review 1.
module hostFifoOrderMutant {
  import hostFifoOrderCase(oldestFirst = false).* from "./hostFifoOrder"
}
