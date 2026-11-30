// Two live copies of one task report the same result once.
//
// A copy claims the report, the other may not append while it holds it. If the claiming
// copy dies before the append the report is still unwritten, so a later copy may report;
// the task itself only moves once. `once` makes the append happen only for a report that
// actually applies. Without it a copy that has nothing left to apply appends the result a
// second time.
//
// The partial append itself (the journal write and the projection apply across a crash) is
// `reportAppend`; this check keeps the append atomic and certifies only its count.
module taskReportRaceCase {
  import lines.* from "../lines"
  const once: bool
  var state: {
    task: Task, copies: Set[int], writes: List[int], interrupted: bool, pending: int
  }
  action init = state' = {
    task: newTask, copies: Set(1, 2), writes: [], interrupted: false, pending: 0
  }
  action begin = all {
    state.task == newTask,
    state' = { ...state, task: beginWork(state.task, 1) }
  }
  action prepare = {
    nondet copy = state.copies.oneOf()
    all {
      state.task != newTask, state.pending == 0,
      state' = { ...state, pending: copy }
    }
  }
  action interrupt = all {
    state.pending > 0, not(state.interrupted),
    state' = { ...state, pending: 0, interrupted: true }
  }
  action commitResult = {
    val nextTask = reportResult(state.task, 1, 1, 7)
    val apply = nextTask != state.task
    all {
      state.pending > 0,
      state' = { ...state, pending: 0, copies: state.copies.exclude(Set(state.pending)),
        task: nextTask, writes: if (apply or not(once)) state.writes.append(7) else state.writes }
    }
  }
  action testCommands = all {
    taskPhase(state.task) == ReadyToReview(NoPayload),
    state' = { ...state, task: enterReview(state.task, []) }
  }
  action step = any { begin, prepare, interrupt, commitResult, testCommands, state' = state }
  pure val raiseFromWork = Set(TooBig, WrongTask).forall(reason =>
    taskMove(beginWork(newTask, 1), Raise(reason), Raised(reason)) == Raised(reason)
  )
  val Safety = raiseFromWork and state.writes.length() <= 1 and
    (state.writes.length() == 1) == Set(ReadyToReview(NoPayload), Reviewing(NoPayload)).contains(taskPhase(state.task))
  val Success = taskPhase(state.task) == Reviewing(NoPayload) and state.writes.length() == 1
  val Fault = state.interrupted and state.copies == Set() and state.writes.length() == 1
}
module taskReportRace {
  import taskReportRaceCase(once = true).* from "./taskReportRace"
}
module taskReportRaceMutant {
  import taskReportRaceCase(once = false).* from "./taskReportRace"
}
