// Every waiting state names who owes the move that ends it and offers that move; a state with
// no owner and no move is a dead end and is refused when it is proposed (B30). The only stuck
// that may remain is a staff not moving (limited, crashed, paused), and it is always shown
// with its task and reason. `owedMove` is the guard; without it a task can be parked in a
// state nobody owes a move for.
module noDeadEndsCase {
  const owedMove: bool
  type Task = First | Second
  type Phase = Sent | Working | WaitingReview | Blocked | Done
  type Party = Assignee | Reviewer | Sender | Engine | Owner | NoDuty
  type StuckReason = Limited | Crashed | Paused
  type StuckState = Stuck(StuckReason) | NotStuck
  type Row = { owes: Party, moves: Set[Phase] }
  pure val tasks = Set(First, Second)

  // The line tables: every waiting state names the party that owes its move and at least one
  // move it can take. `Blocked` is a state with no owner and no move, so entering it strands
  // the task; the guard refuses the entry.
  pure val line: Phase -> Row = Map(
    Sent -> { owes: Assignee, moves: Set(Working) },
    Working -> { owes: Assignee, moves: Set(WaitingReview) },
    WaitingReview -> { owes: Reviewer, moves: Set(Working, Done) },
    Blocked -> { owes: NoDuty, moves: Set() },
    Done -> { owes: NoDuty, moves: Set() },
  )
  pure def waiting(phase: Phase): bool = phase != Done
  pure def owes(phase: Phase): Party = line.get(phase).owes
  pure def moves(phase: Phase): Set[Phase] = line.get(phase).moves
  pure def owed(phase: Phase): bool = owes(phase) != NoDuty and moves(phase).size() > 0
  var state: {
    phase: Task -> Phase,
    stuck: Task -> StuckState,
    shown: Set[(Task, StuckReason)],
    refused: Set[Task],
    owners: Set[Party],
    resumed: bool,
  }
  action init = state' = {
    phase: Map(First -> Sent, Second -> Sent),
    stuck: Map(First -> NotStuck, Second -> NotStuck),
    shown: Set(), refused: Set(), owners: Set(), resumed: false,
  }

  // A move enters a waiting state only when that state owes the move and offers a way out.
  action advance = {
    nondet task = tasks.oneOf()
    nondet plan = Set(Working, WaitingReview, Done).oneOf()
    all {
      state.phase.get(task) != Done,
      state.stuck.get(task) == NotStuck,
      moves(state.phase.get(task)).contains(plan),
      if (not(waiting(plan)) or owed(plan))
        state' = { ...state, phase: state.phase.set(task, plan),
          owners: state.owners.union(Set(owes(plan))) }
      else if (owedMove)
        state' = { ...state, refused: state.refused.union(Set(task)) }
      else
        state' = { ...state, phase: state.phase.set(task, plan) }
    }
  }

  // A proposal parks the task in a state that owes nothing and offers no move.
  action park = {
    nondet task = tasks.oneOf()
    all {
      state.phase.get(task) != Done,
      state.stuck.get(task) == NotStuck,
      if (owedMove)
        state' = { ...state, refused: state.refused.union(Set(task)) }
      else
        state' = { ...state, phase: state.phase.set(task, Blocked) }
    }
  }

  // The only stuck that may remain: the staff is not moving (limited, crashed, paused). It is
  // always shown with its task and reason.
  action stall = {
    nondet task = tasks.oneOf()
    nondet reason = Set(Limited, Crashed, Paused).oneOf()
    all {
      waiting(state.phase.get(task)),
      state.stuck.get(task) == NotStuck,
      state' = { ...state, stuck: state.stuck.set(task, Stuck(reason)),
        shown: state.shown.union(Set((task, reason))) }
    }
  }

  // The staff moves again; the task keeps its waiting state and takes its move.
  action resume = {
    nondet task = tasks.oneOf()
    all {
      match state.stuck.get(task) {
        | Stuck(_) => true
        | NotStuck => false
      },
      state' = { ...state, stuck: state.stuck.set(task, NotStuck), resumed: true }
    }
  }
  action step = any { advance, park, stall, resume, state' = state }

  // Every waiting state has an owner and a move, and every stuck task is shown.
  val Safety = all {
    tasks.forall(task => not(waiting(state.phase.get(task))) or owed(state.phase.get(task))),
    tasks.forall(task => match state.stuck.get(task) {
      | Stuck(reason) => state.shown.contains((task, reason))
      | NotStuck => true
    }),
  }

  // Both tasks walked the line to Done, so every waiting state they passed named its owner.
  val Success = all {
    state.phase.get(First) == Done,
    state.phase.get(Second) == Done,
    state.owners.contains(Assignee) and state.owners.contains(Reviewer),
  }

  // A paused staff showed its task and reason, resumed, and the task still finished.
  val Fault = all {
    state.resumed,
    state.shown.contains((First, Paused)),
    state.phase.get(First) == Done,
  }
}
module noDeadEnds { import noDeadEndsCase(owedMove = true).* from "./noDeadEnds" }
module noDeadEndsMutant { import noDeadEndsCase(owedMove = false).* from "./noDeadEnds" }
