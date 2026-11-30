// A partial report append leaves the journal and the projection agreeing.
//
// The report append has two sides: the journal entry and the projection the page reads.
// A process can die after the journal entry and before the projection applies it, leaving
// the journal exactly one entry ahead. `atomicAppend` is the restart's reconciliation: it
// rebuilds the projection from the journal in one step, so after the restart both sides
// show the same one append. Without it the restart settles with the projection behind and
// the task never leaves Working, so the journal and the projection disagree.
//
// The report is appended at most once: only a Working task can claim the report, and the
// claim is consumed by the journal write.
module reportAppendCase {
  import lines.* from "../lines"
  const atomicAppend: bool
  var state: {
    task: Task, journal: List[int], projection: List[int], copies: Set[int],
    pending: int, staged: bool, interrupted: bool, recovered: bool
  }
  action init = state' = {
    task: newTask, journal: [], projection: [], copies: Set(1, 2),
    pending: 0, staged: false, interrupted: false, recovered: false
  }
  action begin = all {
    state.task == newTask,
    state' = { ...state, task: beginWork(state.task, 1) }
  }
  action prepare = {
    nondet copy = state.copies.oneOf()
    all {
      taskPhase(state.task) == Working(NoPayload), state.pending == 0,
      not(state.staged), not(state.interrupted),
      state' = { ...state, pending: copy }
    }
  }
  // The journal side of the append: one committed entry, the projection not yet applied.
  action writeJournal = all {
    state.pending > 0,
    state' = { ...state, pending: 0, copies: state.copies.exclude(Set(state.pending)),
      journal: state.journal.append(7), staged: true }
  }
  // The ordinary projection applies the committed entry and shows the review.
  action applyProjection = all {
    state.staged, not(state.interrupted),
    state' = { ...state, task: reportResult(state.task, 1, 1, 7), projection: state.journal, staged: false }
  }
  // The process died between the two sides.
  action interrupt = all {
    (state.pending > 0 or state.staged), not(state.interrupted),
    state' = { ...state, pending: 0, interrupted: true }
  }
  // The restart reconciles: the projection is rebuilt from the journal. A pending append
  // with no journal entry has nothing to apply.
  action recover = all {
    state.interrupted,
    if (atomicAppend)
      state' = { ...state, projection: state.journal, staged: false, interrupted: false,
        recovered: true, task: if (state.staged) reportResult(state.task, 1, 1, 7) else state.task }
    else
      state' = { ...state, staged: false, interrupted: false, recovered: true }
  }
  action testCommands = all {
    taskPhase(state.task) == ReadyToReview(NoPayload),
    state' = { ...state, task: enterReview(state.task, []) }
  }
  action step = any {
    begin, prepare, writeJournal, applyProjection, interrupt, recover, testCommands, state' = state
  }
  val Safety = all {
    state.journal.length() <= 1,
    // The projection is either level with the journal or exactly one committed entry behind
    // while the append is still open.
    state.journal == state.projection or
      (state.staged and state.journal.length() == state.projection.length() + 1),
    state.staged implies (state.journal.length() == state.projection.length() + 1 and taskPhase(state.task) == Working(NoPayload)),
    // The review is shown only after the projection has applied the append.
    (taskPhase(state.task) == ReadyToReview(NoPayload) or taskPhase(state.task) == Reviewing(NoPayload)) iff
      (state.projection.length() == 1 and not(state.staged) and not(state.interrupted)),
  }
  val Success = taskPhase(state.task) == Reviewing(NoPayload) and
    state.journal == state.projection and state.journal.length() == 1
  // The partial append was completed on restart and still shows exactly one report.
  val Fault = state.recovered and state.journal == state.projection and state.journal.length() == 1 and
    (taskPhase(state.task) == ReadyToReview(NoPayload) or taskPhase(state.task) == Reviewing(NoPayload))
}
module reportAppend {
  import reportAppendCase(atomicAppend = true).* from "./reportAppend"
}
module reportAppendMutant {
  import reportAppendCase(atomicAppend = false).* from "./reportAppend"
}
