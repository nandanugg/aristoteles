// Only journal moves are listed in journal. Seeing the request is a delivery observation.
module dropPickupCase {
  const checkStop: bool
  type Task = Sent | Working | Requested | Reported | Released | Dropped
  type Session = Live | Paused | Ended
  type Assignment = Work | ParentReview
  type Actor = Current | Other
  type Proof = ExactStop | StillRunning | OlderAttempt
  type Event = Pickup | Request | Stop(Proof) | Close | Report | End | Release
  type Observation = Notice | RepeatRequest | RepeatConfirmation | LaterReport | PausedHold | BadConfirmation | Unauthorized | AlreadyReported
  var state: { task: Task, session: Session, assignment: Assignment, journal: List[Event], saw: Set[Observation] }
  action init = {
    nondet assignment = Set(Work, ParentReview).oneOf()
    state' = { task: Sent, session: Live, assignment: assignment, journal: [], saw: Set() }
  }

  action pickup = all {
    state.task == Sent, state.session == Live,
    state' = { ...state, task: Working, journal: [Pickup] }
  }
  action request = {
    nondet sender = Set(Current, Other).oneOf()
    state' = if (sender == Other) { ...state, saw: state.saw.union(Set(Unauthorized)) }
      else match state.task {
        | Sent => { ...state, task: Dropped, journal: [Close] }
        | Working => { ...state, task: Requested, journal: state.journal.append(Request) }
        | Requested => { ...state, saw: state.saw.union(Set(RepeatRequest)) }
        | Reported => { ...state, saw: state.saw.union(Set(AlreadyReported)) }
        | _ => state
      }
  }
  action availability = all {
    state.task == Working or state.task == Requested,
    state' = { ...state, session: if (state.session == Live) Paused else Live }
  }
  action interaction = {
    nondet report = Set(false, true).oneOf()
    all { state.task == Working or state.task == Requested,
      state' = if (state.session == Paused) { ...state, saw: state.saw.union(Set(PausedHold)) }
        else if (state.task == Requested) { ...state,
          saw: state.saw.union(if (report) Set(Notice, LaterReport) else Set(Notice)) }
        else if (report) { ...state, task: Reported, journal: state.journal.append(Report) }
        else state }
  }
  action confirm = {
    nondet executor = Set(Current, Other).oneOf()
    nondet proof = Set(ExactStop, StillRunning, OlderAttempt).oneOf()
    state' = if (state.task == Dropped and state.journal.length() == 4 and executor == Current and proof == ExactStop)
        { ...state, saw: state.saw.union(Set(RepeatConfirmation)) }
      else if (state.task != Requested or state.session != Live or not(state.saw.contains(Notice)) or
          executor != Current or proof == OlderAttempt or (checkStop and proof != ExactStop))
        { ...state, saw: state.saw.union(Set(BadConfirmation)) }
      else { ...state, task: Dropped, journal: state.journal.concat([Stop(proof), Close]) }
  }
  action end = all {
    state.task == Working or state.task == Requested,
    state' = if (state.task == Requested)
      { ...state, task: Dropped, session: Ended, journal: state.journal.concat([End, Close]) }
      else { ...state, task: Released, session: Ended, journal: state.journal.concat([End, Release]) }
  }
  action step = any { end, pickup, request, availability, interaction, confirm, state' = state }

  // The other direct parts are assumed terminal. Reported still needs its own review.
  val ReadyForParent = state.task == Dropped
  pure val stoppedClose = [Pickup, Request, Stop(ExactStop), Close]
  pure val endedClose = [Pickup, Request, End, Close]
  val Safety = all {
    (state.saw.contains(LaterReport)) implies (state.saw.contains(Notice) and state.task != Reported),
    ReadyForParent implies (state.journal == [Close] or (state.journal == endedClose and state.session == Ended) or
      (state.journal == stoppedClose and state.saw.contains(Notice) and state.session == Live)),
    match state.task {
      | Sent => state.journal == []
      | Working => state.journal == [Pickup]
      | Requested => state.journal == [Pickup, Request] and not(ReadyForParent)
      | Reported => state.journal == [Pickup, Report] and not(ReadyForParent)
      | Released => state.journal == [Pickup, End, Release]
      | Dropped => true
    }
  }
  val Success = state.journal == stoppedClose
  val Fault = state.task == Requested and Set(LaterReport, BadConfirmation, RepeatRequest).subseteq(state.saw)
  val SenderFirst = state.journal == [Close]
  val ReportFirst = state.task == Reported and state.saw.contains(AlreadyReported)
  val PausedRequest = state.task == Requested and state.session == Paused and state.saw.contains(PausedHold) and not(ReadyForParent)
  val ReviewFirst = state.assignment == ParentReview and ReportFirst
  val EndedRequest = state.journal == endedClose
  val RepeatStop = state.journal == stoppedClose and state.saw.contains(RepeatConfirmation)
  val ResumeAndClose = state.journal == stoppedClose and state.saw.contains(PausedHold)
  val ReadNotice = state.task == Requested and state.saw.contains(Notice) and not(state.saw.contains(LaterReport))
}
module dropPickup { import dropPickupCase(checkStop = true).* from "./dropPickup" }
module dropPickupMutant { import dropPickupCase(checkStop = false).* from "./dropPickup" }
