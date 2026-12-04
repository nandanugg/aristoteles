// A paused session holds its work until the reset, and sees the drop request first.
//
// The provider limited the session; its process and context are alive, so the attempt is
// not released. The request waits for the staff's next interaction, and only after the
// reset can the staff stop the attempt, or the session end and the engine close the task.
// `holdPaused` is the guard that the interaction while paused only reads the request;
// dropping it lets the paused attempt report over the pending drop.
module dropPauseCase {
  const holdPaused: bool
  type Task = Working | Requested | Reported | Dropped
  type Session = Live | Paused | Ended
  type Event = Pickup | Request | Report | End | Stop | Close
  type Observation = PausedHold | Notice
  var state: { task: Task, session: Session, journal: List[Event], saw: Set[Observation] }

  action init = state' = { task: Working, session: Live, journal: [Pickup], saw: Set() }
  action request = all {
    state.task == Working,
    state' = { ...state, task: Requested, journal: state.journal.append(Request) }
  }
  action availability = all {
    state.task == Requested, state.session == Live or state.session == Paused,
    state' = { ...state, session: if (state.session == Live) Paused else Live }
  }
  action interaction = all {
    state.task == Requested,
    if (state.session == Paused and holdPaused)
      state' = { ...state, saw: state.saw.union(Set(PausedHold)) }
    else if (state.session == Paused)
      state' = { ...state, task: Reported, journal: state.journal.append(Report) }
    else state' = { ...state, saw: state.saw.union(Set(Notice)) }
  }
  action confirm = all {
    state.task == Requested, state.session == Live, state.saw.contains(Notice),
    state' = { ...state, task: Dropped, journal: state.journal.append(Stop) }
  }
  action end = all {
    state.task == Requested,
    state' = { ...state, task: Dropped, session: Ended, journal: state.journal.concat([End, Close]) }
  }
  action step = any { request, availability, interaction, confirm, end, state' = state }

  def seen(event: Event): bool = state.journal.indices().exists(i => state.journal.nth(i) == event)
  pure val stopped = [Pickup, Request, Stop]
  pure val endedClose = [Pickup, Request, End, Close]
  val Safety = all {
    // A confirmed stop and a session-end close are different paths: never one journal.
    not(seen(Stop) and seen(Close)),
    match state.task {
    | Working => state.journal == [Pickup]
    | Requested => state.journal == [Pickup, Request]
    | Reported => state.journal == [Pickup, Request, Report] and state.session == Live
    | Dropped => (state.journal == stopped and state.session == Live) or
      (state.journal == endedClose and state.session == Ended)
    },
    state.saw.contains(PausedHold) implies (state.task == Requested or state.task == Dropped),
  }
  val Success = state.task == Dropped and state.journal == stopped and
    Set(PausedHold, Notice).subseteq(state.saw)
  // The request waits while the session is paused.
  val Fault = state.task == Requested and state.session == Paused and state.saw.contains(PausedHold)
  val PausedReport = state.task == Reported and state.session == Paused
}
module dropPause { import dropPauseCase(holdPaused = true).* from "./dropPause" }
module dropPauseMutant { import dropPauseCase(holdPaused = false).* from "./dropPause" }
