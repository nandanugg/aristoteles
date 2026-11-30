// A grouped report is one append: every member's fact lands under that member. A serving
// child that dies mid-report leaves every member intact and releases the group together at
// its place. `groupAtomicOnDeath` is the guard: without it the death releases one member
// and strands the other under the dead child.
module groupReportRestartCase {
  const groupAtomicOnDeath: bool
  type Review = | Waiting | Running | Reviewed
  pure val first = 1
  pure val second = 2
  pure val later = 3
  pure val members = Set(first, second)
  pure val place = List(first, second, later)
  var state: {
    queue: List[int], review: int -> Review, facts: int -> int,
    serving: bool, reporting: bool, dead: bool, released: bool, half: bool
  }
  action init = state' = {
    queue: List(later), review: Map(first -> Running, second -> Running, later -> Waiting),
    facts: Map(), serving: true, reporting: false, dead: false, released: false, half: false
  }
  // The child starts the group's one report; nothing is filed yet.
  action beginReport = all {
    state.serving, not(state.reporting),
    state' = { ...state, reporting: true }
  }
  // One append files every member's fact under that member and completes the whole group.
  action report = all {
    state.serving, state.reporting,
    state' = { ...state, serving: false, reporting: false,
      review: state.review.set(first, Reviewed).set(second, Reviewed),
      facts: state.facts.put(first, first).put(second, second) }
  }
  // The child dies before the append. The recovery releases the group together at its
  // place; the mutant releases one member and leaves the other running under the dead child.
  action dieMidReport = all {
    state.serving, state.reporting,
    if (groupAtomicOnDeath)
      state' = { ...state, serving: false, reporting: false, dead: true, released: true,
        queue: place, review: state.review.set(first, Waiting).set(second, Waiting) }
    else state' = { ...state, serving: false, reporting: false, dead: true, released: true,
        half: true, queue: List(first, later), review: state.review.set(first, Waiting) }
  }
  action step = any { beginReport, report, dieMidReport, state' = state }
  // Every member shares one review state, every fact names its member, a released group
  // sits whole at its place with nothing filed, and no member runs without its child.
  val together = state.review.get(first) == state.review.get(second)
  val running = state.review.get(first) == Running
  val reviewed = state.review.get(first) == Reviewed
  val ownFacts = state.facts.keys().forall(id => state.facts.get(id) == id)
  val wholeFacts = state.facts.keys() == Set() or state.facts.keys() == members
  val Safety = together and ownFacts and wholeFacts and not(state.half) and
    (state.serving implies running and state.queue == List(later)) and
    (not(state.serving) implies not(running) and
      (state.queue == List(later) or state.queue == place)) and
    (state.released implies state.review.get(first) == Waiting and
      state.queue == place and state.facts.keys() == Set()) and
    (reviewed == (state.facts.keys() == members))
  // The whole grouped report filed both facts under their members.
  val Success = state.review.get(first) == Reviewed and state.review.get(second) == Reviewed and
    state.facts.keys() == members and state.facts.get(first) == first and state.facts.get(second) == second
  // The child died mid-report; the group was released whole at its place, nothing filed.
  val Fault = state.dead and state.released and state.queue == place and
    state.review.get(first) == Waiting and state.review.get(second) == Waiting and
    state.facts.keys() == Set()
}
module groupReportRestart {
  import groupReportRestartCase(groupAtomicOnDeath = true).* from "./groupReportRestart"
}
module groupReportRestartMutant {
  import groupReportRestartCase(groupAtomicOnDeath = false).* from "./groupReportRestart"
}
