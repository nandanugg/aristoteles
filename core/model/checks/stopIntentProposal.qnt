// A drop or take-as-is of a raised task stops the open proposal-review child before the
// move appends. The stop intent is durable before the child is stopped, so a process that
// dies with the stop landed (or before it) leaves the restart the intent it needs: the
// move re-runs with its child, or completes, and the proposal review never stays Assigned
// without a child. `intentBeforeStop` is the guard; without it the stop strands the review.
module stopIntentProposalCase {
  const intentBeforeStop: bool
  type TaskPhase = Raised | Dropped
  type Assignment = Assigned | Waiting
  type Child = Running | Stopped | None
  var state: {
    task: TaskPhase, review: Assignment, child: Child, intent: bool,
    interrupted: bool, crashed: bool, restopped: bool, recovered: bool, stranded: bool,
  }

  action init = state' = {
    task: Raised, review: Assigned, child: Running, intent: false,
    interrupted: false, crashed: false, restopped: false, recovered: false, stranded: false,
  }
  // The ordinary drop: intent, confirmed stop and append in one uninterrupted flow.
  action drop = all {
    state.task == Raised, state.review == Assigned, state.child == Running,
    not(state.interrupted), not(state.crashed),
    state' = { ...state, task: Dropped, review: Waiting, child: None },
  }
  // The process dies while stopping the proposal-review child. `landed` says whether the
  // stop returned; the intent is written first when the guard holds.
  action interrupt = {
    nondet landed = Set(true, false).oneOf()
    val child = if (landed) Stopped else Running
    all {
      state.task == Raised, state.review == Assigned, state.child == Running,
      not(state.interrupted),
      state' = { ...state, child: child, intent: intentBeforeStop,
        interrupted: true, crashed: true },
    }
  }
  // The restart reads the intent: it re-runs the stop with the live child or completes the
  // move with the stopped one. With no intent it has nothing to resume: the review keeps
  // its assignment and loses its child.
  action restart = all {
    state.interrupted,
    if (state.intent)
      state' = { ...state, task: Dropped, review: Waiting, child: None, intent: false,
        interrupted: false, recovered: true, restopped: state.child == Running }
    else
      state' = { ...state, child: Stopped, intent: false, interrupted: false, stranded: true },
  }
  action step = any { drop, interrupt, restart, state' = state }

  val Safety = all {
    // No proposal review stays Assigned without a child once reconciliation has run.
    not(state.stranded),
    (state.review == Assigned and state.child != Running) implies state.interrupted,
    // The move completes once; the proposal review and its child are gone.
    state.task == Dropped implies (state.review == Waiting and state.child == None),
    // An outstanding intent names the live assignment it will reconcile.
    state.intent implies (state.review == Assigned and state.child != None and state.task == Raised),
    state.recovered implies (state.task == Dropped and state.review == Waiting and not(state.intent)),
  }
  val Success = state.task == Dropped and state.review == Waiting and not(state.crashed)
  // The crash landed after the intent but before the stop returned; the restart re-ran the
  // stop with its child and then completed the move.
  val Fault = state.crashed and state.recovered and state.restopped and
    state.task == Dropped and state.child == None
}
module stopIntentProposal { import stopIntentProposalCase(intentBeforeStop = true).* from "./stopIntentProposal" }
// The stop has no intent: the restart strands the review Assigned with no child.
module stopIntentProposalMutant { import stopIntentProposalCase(intentBeforeStop = false).* from "./stopIntentProposal" }
