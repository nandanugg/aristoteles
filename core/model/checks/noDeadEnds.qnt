// Every waiting state names who owes the move that ends it and offers that move; a state
// with no owner or no move is a dead end and is refused when proposed. `owedMove` is the
// guard; without it a task can move into a state nobody owes a move for.
//
// A stuck staff (limited, crashed, paused) must be shown with its task and reason; that
// claim is `stuckShown`, which keeps `owedMove` faithful. The wait line is `lines.waitLine`.
module noDeadEndsCase {
  import waitLine.* from "../lines"
  const owedMove: bool
  const showStuck: bool
  type Task = First | Second
  type StuckReason = Limited | Crashed | Paused
  type StuckState = Stuck(StuckReason) | NotStuck
  pure val tasks = Set(First, Second)
  var state: {
    phase: Task -> WaitPhase, stuck: Task -> StuckState,
    shown: Set[(Task, StuckReason)], refused: Set[Task],
    owners: Set[WaitParty], resumed: bool,
  }
  action init = state' = {
    phase: Map(First -> Sent, Second -> Sent), stuck: Map(First -> NotStuck, Second -> NotStuck),
    shown: Set(), refused: Set(), owners: Set(), resumed: false,
  }

  // A move enters a waiting state only when that state owes the move and offers a way out.
  // `Blocked` is in the plan set, so the refusal path is live in the real walk.
  action advance = {
    nondet task = tasks.oneOf()
    nondet plan = Set(Working, WaitingReview, Done, Blocked).oneOf()
    all {
      state.phase.get(task) != Done, state.stuck.get(task) == NotStuck,
      waitMoves(state.phase.get(task)).contains(plan),
      if (not(waitingIn(plan)) or waitOwned(plan))
        state' = { ...state, phase: state.phase.set(task, plan), owners: state.owners.union(Set(waitOwed(plan))) }
      else if (owedMove) state' = { ...state, refused: state.refused.union(Set(task)) }
      else state' = { ...state, phase: state.phase.set(task, plan) }
    }
  }

  // The staff is not moving; the stuck task is shown with its reason.
  action stall = {
    nondet task = tasks.oneOf()
    nondet reason = Set(Limited, Crashed, Paused).oneOf()
    all {
      waitingIn(state.phase.get(task)), state.stuck.get(task) == NotStuck,
      state' = { ...state, stuck: state.stuck.set(task, Stuck(reason)),
        shown: if (showStuck) state.shown.union(Set((task, reason))) else state.shown }
    }
  }

  // The staff moves again; the task keeps its waiting state and takes its move.
  action resume = {
    nondet task = tasks.oneOf()
    all {
      state.stuck.get(task) != NotStuck,
      state' = { ...state, stuck: state.stuck.set(task, NotStuck), resumed: true }
    }
  }
  action step = any { advance, stall, resume, state' = state }

  // Every waiting state has an owner and a move, and every stuck task is shown.
  val Safety = all {
    tasks.forall(task => not(waitingIn(state.phase.get(task))) or waitOwned(state.phase.get(task))),
    tasks.forall(task => match state.stuck.get(task) {
      | Stuck(reason) => state.shown.contains((task, reason))
      | NotStuck => true }),
  }

  // Both tasks walked the line to Done, so every waiting state they passed named its owner.
  val Success = all {
    state.phase.get(First) == Done, state.phase.get(Second) == Done,
    state.owners.contains(Assignee) and state.owners.contains(Reviewer),
  }

  // A paused staff showed its task and reason, resumed, and the task still finished.
  val Fault = all { state.resumed, state.shown.contains((First, Paused)), state.phase.get(First) == Done }
}
module noDeadEnds { import noDeadEndsCase(owedMove = true, showStuck = true).* from "./noDeadEnds" }
module noDeadEndsMutant { import noDeadEndsCase(owedMove = false, showStuck = true).* from "./noDeadEnds" }
