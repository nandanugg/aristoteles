// A grouped report is one act: it files every member's fact under that member and
// completes the whole group together, or it files nothing.
module hostFifoReportCase {
  import hostQueue.* from "../host-queue"
  // atomic: one report files every member's fact and completes the group together.
  // attributed: each filed fact names the member that reported it.
  const atomic: bool
  const attributed: bool
  type Review = | Running | Reviewed
  pure val first = 1
  pure val second = 2
  pure val members = Set(first, second)
  var state: {
    queue: List[int], review: int -> Review, started: List[int],
    factOf: int -> int, triedAgain: bool
  }
  action init = state' = {
    queue: [], review: Map(first -> Running, second -> Running), started: [first],
    factOf: Map(), triedAgain: false
  }
  // A grouped report files each member's fact under that member; a flattened report files
  // the group's fact under the first member and leaves the rest running.
  action report = {
    nondet id = members.oneOf()
    if (state.review.get(id) == Running)
      if (atomic)
        all {
          state.review.get(first) == Running and state.review.get(second) == Running,
          state' = { ...state, review: state.review.set(first, Reviewed).set(second, Reviewed),
            factOf: if (attributed)
              state.factOf.put(first, first).put(second, second)
              else state.factOf.put(first, first).put(second, first) }
        }
      else state' = { ...state, review: state.review.set(id, Reviewed),
        factOf: state.factOf.put(id, if (attributed) id else first) }
    else state' = { ...state, triedAgain: true }
  }
  action step = any { report, state' = state }
  // The group completes atomically and every filed fact names the member that reported it.
  val allDone = members.forall(id => state.review.get(id) == Reviewed)
  val noneDone = members.forall(id => state.review.get(id) != Reviewed)
  val ownFacts = state.factOf.keys().forall(id => state.factOf.get(id) == id)
  val Safety = ownFacts and (allDone or noneDone)
  // Both members' facts are filed under themselves.
  val Success = allDone and state.factOf.keys() == members
  // The refused report: reporting a member after the group already completed.
  val Fault = state.triedAgain
}
module hostFifoReport {
  import hostFifoReportCase(atomic = true, attributed = true).* from "./hostFifoReport"
}
// Not atomic: each report completes one member alone and the group is reviewed one at a time.
module hostFifoReportMutant {
  import hostFifoReportCase(atomic = false, attributed = true).* from "./hostFifoReport"
}
