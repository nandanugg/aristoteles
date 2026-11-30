// A released review returns to the entry it held, so it opens before a later review.
module hostFifoSlotReleaseCase {
  import hostQueue.* from "../host-queue"

  // keepsEntry: a release returns the review to its entry (the ruling). False sends it back.
  const keepsEntry: bool

  type Review = | Waiting | Running | Done
  pure val held = 1
  pure val later = 2
  pure val reviews = Set(held, later)
  pure val slots = 1

  var state: {
    queue: List[int], review: int -> Review, started: List[int],
    running: Set[int], released: bool, triedJump: bool
  }

  // The held review arrived first and is running; the later review waits behind it.
  action init = state' = {
    queue: List(later), review: Map(held -> Running, later -> Waiting),
    started: [], running: Set(held), released: false, triedJump: false
  }

  // The release frees the slot and returns the review to its entry, ahead of the later one.
  action release = all {
    state.review.get(held) == Running,
    not(state.released),
    state' = { ...state,
      queue: if (keepsEntry) List(held).concat(state.queue) else state.queue.append(held),
      review: state.review.set(held, Waiting),
      running: state.running.exclude(Set(held)),
      released: true }
  }

  action dispatch = {
    nondet id = reviews.oneOf()
    val due = if (state.queue.length() > 0) state.queue.nth(0) else -1
    all {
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
      member(state.started, id),
      state' = { ...state, review: state.review.set(id, Done), running: state.running.exclude(Set(id)) }
    }
  }

  action step = any { release, dispatch, finish, state' = state }

  // One slot at a time, and the released review opens before the later review.
  val Safety = state.running.size() <= slots and precedes(state.started, held, later)

  // Both reviews opened, the released one first, and the queue drained.
  val Success = state.started.length() == 2 and state.queue.length() == 0 and
    state.started[0] == held and state.started[1] == later

  // The refused attempt: opening the later review while the released one waits ahead.
  val Fault = state.triedJump and precedes(state.started, later, held)
}

module hostFifoSlotRelease {
  import hostFifoSlotReleaseCase(keepsEntry = true).* from "./hostFifoSlotRelease"
}

// Appending a released review to the back of the queue lets the later review open first.
module hostFifoSlotReleaseMutant {
  import hostFifoSlotReleaseCase(keepsEntry = false).* from "./hostFifoSlotRelease"
}
