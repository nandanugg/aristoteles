// A drop request on an assigned parent review blocks a late review report and closes
// the parent only on the reviewer's Review stop confirmation or session end, whereas
// a review report that lands first finishes the parent Done and refuses a later drop.
//
// While the drop request is outstanding, the review child still holds the assignment:
// a late review report is refused with the stop notice, and only `stopped` or the
// reviewer session ending (`Ended` + `close`) closes the parent `Dropped`.
// `blocksLateReview` is the guard: dropping it admits a late review report while
// `Requested`, finishing the parent `Done` over the pending drop.
module parentReviewDropRaceCase {
  const blocksLateReview: bool
  type Phase = Assigned | Requested | Done | Dropped
  type Session = Live | Ended
  type Event = DropRequest | ReviewDone | Stopped | EndSession | Close
  type Observation = LateReviewRefused | LateDropRefused
  var state: {
    phase: Phase, session: Session, journal: List[Event],
    saw: Set[Observation], lateReview: bool,
  }

  action init = state' = {
    phase: Assigned, session: Live, journal: [], saw: Set(), lateReview: false,
  }
  action drop = all {
    state.phase == Assigned or state.phase == Done,
    state' = if (state.phase == Assigned)
      { ...state, phase: Requested, journal: state.journal.append(DropRequest) }
    else
      { ...state, saw: state.saw.union(Set(LateDropRefused)) }
  }
  action review = all {
    state.session == Live,
    state.phase == Assigned or state.phase == Requested,
    state' = if (state.phase == Assigned)
      { ...state, phase: Done, journal: state.journal.append(ReviewDone) }
    else if (blocksLateReview)
      { ...state, saw: state.saw.union(Set(LateReviewRefused)) }
    else
      { ...state, phase: Done, lateReview: true, journal: state.journal.append(ReviewDone) }
  }
  action confirmStop = all {
    state.phase == Requested, state.session == Live,
    state' = { ...state, phase: Dropped, journal: state.journal.append(Stopped) }
  }
  action endSession = all {
    state.phase == Requested, state.session == Live,
    state' = { ...state, phase: Dropped, session: Ended,
      journal: state.journal.concat([EndSession, Close]) }
  }
  action step = any { drop, review, confirmStop, endSession, state' = state }

  def seen(event: Event): bool = state.journal.indices().exists(i => state.journal.nth(i) == event)
  pure val stopped = [DropRequest, Stopped]
  pure val endedClose = [DropRequest, EndSession, Close]
  val Safety = all {
    not(state.lateReview),
    not(seen(DropRequest) and seen(ReviewDone)),
    not(seen(Stopped) and seen(Close)),
    match state.phase {
    | Assigned => state.journal == [] and state.session == Live
    | Requested => state.journal == [DropRequest] and state.session == Live
    | Done => state.journal == [ReviewDone] and state.session == Live
    | Dropped => (state.journal == stopped and state.session == Live) or
      (state.journal == endedClose and state.session == Ended)
    },
    state.saw.contains(LateReviewRefused) implies (state.phase == Requested or state.phase == Dropped),
    state.saw.contains(LateDropRefused) implies state.phase == Done,
  }
  val Success = state.phase == Done and state.saw.contains(LateDropRefused)
  val Fault = state.phase == Dropped and state.saw.contains(LateReviewRefused)
  val ClosedByStop = state.phase == Dropped and state.journal == stopped and state.saw.contains(LateReviewRefused)
  val ClosedByEnd = state.phase == Dropped and state.journal == endedClose and state.saw.contains(LateReviewRefused)
}
module parentReviewDropRace {
  import parentReviewDropRaceCase(blocksLateReview = true).* from "./parentReviewDropRace"
}
module parentReviewDropRaceMutant {
  import parentReviewDropRaceCase(blocksLateReview = false).* from "./parentReviewDropRace"
}
