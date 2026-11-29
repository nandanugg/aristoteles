// The host's derived review FIFO (plan/types/CODE-PLAN-2.md, "Task review, the
// FIFO, and guidance changes"):
//
//   - a parent is inserted at the position of its earliest waiting child and
//     gathers its waiting children there, in their existing order;
//   - a later queued child joins its existing parent group;
//   - dispatch is FIFO among the *ready* reviews: a review that is queued but not
//     ready does not hold the slot, so an unrelated ready review may use a free
//     slot while the parent waits;
//   - once the parent is ready, its queue position gives it priority over later
//     waiting reviews; running reviews keep their assignments.
//
// The case is the ruling's own example, with one later child:
//   [Ra1, Rb, Ra2] + Sa  ->  [Sa(Ra1, Ra2), Rb]  ->  + Ra3 joins the group
// One host slot pair (two subagents) is enough to show both halves of the ruling:
// Rb starts in a free slot while Sa waits, then Sa starts at its position.
//
// Registered check (concurrency, timing, out of order). The local `Review` sum keeps
// the queue case small; it describes the dispatcher, not the task machine.
module hostFifoCase {
  // gather: insert the parent at its earliest waiting child's position and merge
  // its waiting children into that group (the ruling). False is today's
  // hostTaskQueue, which only orders by arrival and never groups.
  const gather: bool
  // skipUnready: offer the first *ready* queued review (the ruling). False is
  // today's mayAssignTaskReview, which only ever offers the head of the queue.
  const skipUnready: bool

  // Landing replaces this with lines.Review = | Waiting | By(int); a review is
  // Running while By(slot) and Done once its outcome is recorded.
  type Review = | Waiting | Running | Done

  pure val ra1 = 1
  pure val ra2 = 2
  pure val ra3 = 3
  pure val rb = 4
  pure val sa = 5
  pure val cast = Set(ra1, ra2, ra3, rb, sa)
  pure val slots = 2

  // Ra1, Ra2 and Ra3 are Sa's direct parts; Rb is unrelated work.
  pure def childOf(id: int): int = if (id == ra1 or id == ra2 or id == ra3) sa else 0

  // A parent is ready only once every direct part is Done; a leaf review is
  // ready as soon as it is queued.
  pure def ready(review: int -> Review, id: int): bool =
    if (id == sa) review.get(ra1) == Done and review.get(ra2) == Done and review.get(ra3) == Done
    else true

  // The ruled queue after the parent is inserted: the group takes the earliest
  // child's position, children in their existing order, the parent first.
  pure def gatherAt(queue: List[int], parent: int): List[int] = {
    val kids = queue.select(id => childOf(id) == parent)
    val out = queue.foldl({ placed: false, list: [] }, (acc, id) =>
      if (childOf(id) != parent) { ...acc, list: acc.list.append(id) }
      else if (acc.placed) acc
      else { placed: true, list: acc.list.append(parent).concat(kids) })
    out.list
  }

  // A later queued child joins its existing parent group: it lands after the
  // group's last member, before whatever the group precedes.
  pure def joinGroup(queue: List[int], child: int, parent: int): List[int] = {
    val out = queue.foldl({ closed: false, list: [] }, (acc, id) =>
      if (acc.closed) { ...acc, list: acc.list.append(id) }
      else if (id == parent or childOf(id) == parent) { ...acc, list: acc.list.append(id) }
      else { closed: true, list: acc.list.append(child).append(id) })
    if (out.closed) out.list else out.list.append(child)
  }

  // The review a dispatch may open now: the first ready queued review, or, with
  // today's guard, the head of the queue only. -1 means nothing may start.
  pure def nextStart(queue: List[int], review: int -> Review, skip: bool): int = {
    val candidates = queue.select(id => review.get(id) == Waiting and ready(review, id))
    if (skip)
      if (candidates.length() > 0) candidates[0] else -1
    else if (queue.length() > 0 and member(candidates, queue[0])) queue[0] else -1
  }

  var state: {
    queue: List[int], review: int -> Review, arrived: Set[int],
    started: List[int], busy: Set[int],
    triedJump: bool, triedUnready: bool, triedDisplace: bool
  }

  action init = state' = {
    queue: [],
    review: Map(ra1 -> Waiting, ra2 -> Waiting, ra3 -> Waiting, rb -> Waiting, sa -> Waiting),
    arrived: Set(), started: [], busy: Set(),
    triedJump: false, triedUnready: false, triedDisplace: false
  }

  // Arrivals follow the ruling's example: Ra1, Rb, Ra2, then Sa, then the later
  // child Ra3. Dispatch opens only once every entry is queued, so the case is
  // about the order of one fixed queue rather than about arrival timing.
  action arriveRa1 = all {
    state.arrived == Set(),
    state' = { ...state, queue: state.queue.append(ra1), arrived: state.arrived.union(Set(ra1)) }
  }

  action arriveRb = all {
    state.arrived == Set(ra1),
    state' = { ...state, queue: state.queue.append(rb), arrived: state.arrived.union(Set(rb)) }
  }

  action arriveRa2 = all {
    state.arrived == Set(ra1, rb),
    state' = { ...state, queue: state.queue.append(ra2), arrived: state.arrived.union(Set(ra2)) }
  }

  action insertSa = all {
    state.arrived == Set(ra1, rb, ra2),
    state' = { ...state,
      queue: if (gather) gatherAt(state.queue, sa) else state.queue.append(sa),
      arrived: state.arrived.union(Set(sa)) }
  }

  action arriveRa3 = all {
    state.arrived == Set(ra1, rb, ra2, sa),
    state' = { ...state,
      queue: if (gather) joinGroup(state.queue, ra3, sa) else state.queue.append(ra3),
      arrived: state.arrived.union(Set(ra3)) }
  }

  action dispatch = {
    nondet id = cast.oneOf()
    val due = nextStart(state.queue, state.review, skipUnready)
    val free = state.busy.size() < slots
    all {
      state.arrived == cast,
      if (id == due and state.review.get(id) == Waiting and free)
        state' = { ...state,
          queue: state.queue.select(other => other != id),
          review: state.review.set(id, Running),
          started: state.started.append(id),
          busy: state.busy.union(Set(id)) }
      else state' = { ...state,
        triedJump: state.triedJump or
          (state.review.get(id) == Waiting and id != due and due >= 0 and free),
        triedUnready: state.triedUnready or
          (state.review.get(id) == Waiting and id == sa and not(ready(state.review, sa))),
        triedDisplace: state.triedDisplace or state.review.get(id) == Running }
    }
  }

  action finish = {
    nondet id = cast.filter(i => state.review.get(i) == Running).oneOf()
    state' = { ...state, review: state.review.set(id, Done), busy: state.busy.exclude(Set(id)) }
  }

  action step = any { arriveRa1, arriveRb, arriveRa2, insertSa, arriveRa3, dispatch, finish, state' = state }

  pure def member(history: List[int], id: int): bool =
    history.foldl(false, (found, other) => found or other == id)

  pure def unique(history: List[int]): bool =
    history.indices().forall(i => history.indices().forall(j => i == j or history[i] != history[j]))

  pure def indexOf(history: List[int], id: int): int =
    history.foldl((0, -1), (acc, other) =>
      (acc._1 + 1, if (acc._2 < 0 and other == id) acc._1 else acc._2))._2

  // x opened before y whenever y opened at all.
  pure def precedes(history: List[int], x: int, y: int): bool = {
    val later = indexOf(history, y)
    later < 0 or (indexOf(history, x) >= 0 and indexOf(history, x) < later)
  }

  // The group keeps the earliest child's position, so the children open in their
  // existing order and before the unrelated Rb; the parent opens after its parts.
  // Rb against Sa is timing: Rb may use a free slot while Sa is not ready, and Sa
  // must take the next free slot once it is (the dispatch rule, and the case
  // below). No review opens twice, and no running review loses its slot.
  val Safety =
    precedes(state.started, ra1, ra2) and precedes(state.started, ra2, ra3) and
    precedes(state.started, ra1, ra3) and
    precedes(state.started, ra1, rb) and precedes(state.started, ra2, rb) and precedes(state.started, ra3, rb) and
    precedes(state.started, ra1, sa) and precedes(state.started, ra2, sa) and precedes(state.started, ra3, sa) and
    unique(state.started) and
    state.busy.size() <= slots and
    (not(member(state.started, sa)) or
      (state.review.get(ra1) == Done and state.review.get(ra2) == Done and state.review.get(ra3) == Done))

  // Every review opened and the queue drained, with the unrelated Rb using a free
  // slot before the parent is ready (the ruling's second half).
  val Success = state.started.length() == 5 and state.queue.length() == 0 and precedes(state.started, rb, sa)

  // The refused attempts that the ruling must refuse: jumping a ready review that
  // waits earlier, opening the parent before its parts are Done, and taking a
  // slot that a running review already holds.
  val Fault = state.triedJump and state.triedUnready and state.triedDisplace
}

module hostFifo {
  import hostFifoCase(gather = true, skipUnready = true).* from "./hostFifo"
}

// Today's implementation: arrival order only (no group position), and the head
// of the queue is the only offer. Breaks Safety at the second dispatch: Rb opens
// while Ra2, already queued in the group's position, waits.
module hostFifoMutant {
  import hostFifoCase(gather = false, skipUnready = true).* from "./hostFifo"
}

// Not registered: head-of-queue blocking alone is a liveness defect, not a Safety
// one. With groups, the unready parent holds the head and nothing ever opens, so
// no trace reaches Success; the prefix order itself still holds.
module hostFifoBlockMutant {
  import hostFifoCase(gather = true, skipUnready = false).* from "./hostFifo"
}
