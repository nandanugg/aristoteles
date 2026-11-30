// Close waits for a confirmed stop by the current executor.
//
// The sender's request alone does not free the work. The staff reports an exact stop of
// its own attempt, seen after the request, and the engine closes the task in the same
// append. Another executor, a still-running attempt or an older attempt's proof is
// refused. `checkStop` is the guard that the proof is the exact stop; dropping it closes
// the task on a still-running attempt.
module dropPickupCase {
  const checkStop: bool
  type Task = Sent | Working | Requested | Dropped
  type Session = Live | Ended
  type Actor = Current | Other
  type Proof = ExactStop | StillRunning | OlderAttempt
  type Event = Pickup | Request | Stop(Proof) | Close | End
  type Observation = Notice | BadConfirmation
  type Assignment = Work | ParentReview
  var state: { task: Task, session: Session, assignment: Assignment, journal: List[Event], saw: Set[Observation] }

  action init = {
    nondet assignment = Set(Work, ParentReview).oneOf()
    state' = { task: Sent, session: Live, assignment: assignment, journal: [], saw: Set() }
  }
  action pickup = all {
    state.task == Sent,
    state' = { ...state, task: Working, journal: [Pickup] }
  }
  action request = all {
    state.task == Working,
    state' = { ...state, task: Requested, journal: state.journal.append(Request) }
  }
  action interaction = all {
    state.task == Requested, state.session == Live,
    state' = { ...state, saw: state.saw.union(Set(Notice)) }
  }
  action confirm = {
    nondet executor = Set(Current, Other).oneOf()
    nondet proof = Set(ExactStop, StillRunning, OlderAttempt).oneOf()
    state' = if (state.task == Requested and state.session == Live and
        state.saw.contains(Notice) and executor == Current and proof != OlderAttempt and
        (not(checkStop) or proof == ExactStop))
        { ...state, task: Dropped, journal: state.journal.concat([Stop(proof), Close]) }
      else { ...state, saw: state.saw.union(Set(BadConfirmation)) }
  }
  action end = all {
    state.task == Requested,
    state' = { ...state, task: Dropped, session: Ended,
      journal: state.journal.concat([End, Close]) }
  }
  action step = any { pickup, request, interaction, confirm, end, state' = state }

  pure val stoppedClose = [Pickup, Request, Stop(ExactStop), Close]
  pure val endedClose = [Pickup, Request, End, Close]
  val Safety = all {
    state.task != Dropped or state.journal == stoppedClose or
      (state.journal == endedClose and state.session == Ended),
    match state.task {
    | Sent => state.journal == []
    | Working => state.journal == [Pickup]
    | Requested => state.journal == [Pickup, Request]
    | Dropped => true
    },
  }
  val Success = state.journal == stoppedClose
  val Fault = state.task == Requested and state.saw.contains(BadConfirmation)
  // A parent review takes the same stop-and-close path as ordinary work.
  val ReviewStop = state.assignment == ParentReview and state.journal == stoppedClose
  val EndedRequest = state.journal == endedClose
  val StillRunningRefused = state.saw.contains(BadConfirmation) and state.task == Requested
}
module dropPickup { import dropPickupCase(checkStop = true).* from "./dropPickup" }
module dropPickupMutant { import dropPickupCase(checkStop = false).* from "./dropPickup" }
