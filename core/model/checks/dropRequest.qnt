// The sender's drop request is recorded once and a report after it is refused.
//
// While the request is outstanding the attempt still owns the work. The staff sees the
// request at the next interaction instead of reporting, and a repeated request adds
// nothing. `requestRecorded` is the guard: dropping it accepts a report after the
// request, so `lateReport` records the hidden acceptance.
module dropRequestCase {
  const requestRecorded: bool
  type Task = Sent | Working | Requested | Reported | Dropped
  type Actor = Sender | Other
  type Event = Pickup | Request | Report | Close
  type Observation = RepeatRequest | LateReport | Unauthorized
  var state: { task: Task, journal: List[Event], saw: Set[Observation], lateReport: bool }

  action init = state' = { task: Sent, journal: [], saw: Set(), lateReport: false }
  action pickup = all {
    state.task == Sent,
    state' = { ...state, task: Working, journal: [Pickup] }
  }
  action request = {
    nondet actor = Set(Sender, Other).oneOf()
    state' = if (actor == Other) { ...state, saw: state.saw.union(Set(Unauthorized)) }
      else match state.task {
        | Sent => { ...state, task: Dropped, journal: [Close] }
        | Working => { ...state, task: Requested, journal: state.journal.append(Request) }
        | Requested => { ...state, saw: state.saw.union(Set(RepeatRequest)) }
        | _ => state
      }
  }
  action report = all {
    state.task == Working or state.task == Requested,
    state' = if (state.task == Working)
        { ...state, task: Reported, journal: state.journal.append(Report) }
      else if (requestRecorded) { ...state, saw: state.saw.union(Set(LateReport)) }
      else { ...state, task: Reported, lateReport: true, journal: state.journal.append(Report) } }
  action step = any { pickup, request, report, state' = state }

  val Safety = all {
    not(state.lateReport),
    match state.task {
    | Sent => state.journal == []
    | Working => state.journal == [Pickup]
    | Requested => state.journal == [Pickup, Request]
    | Reported => state.journal == [Pickup, Report]
    | Dropped => state.journal == [Close]
    },
    state.saw.contains(LateReport) implies state.task == Requested,
  }
  val Success = state.task == Requested and state.saw.contains(RepeatRequest)
  val Fault = state.task == Requested and Set(LateReport, RepeatRequest, Unauthorized).subseteq(state.saw)
  val SenderFirst = state.journal == [Close]
  val ReportFirst = state.task == Reported and state.saw.contains(Unauthorized)
}
module dropRequest { import dropRequestCase(requestRecorded = true).* from "./dropRequest" }
module dropRequestMutant { import dropRequestCase(requestRecorded = false).* from "./dropRequest" }
