// A leftover acceptance stop intent whose assignment still has a live child starts no
// second child and is cleared; the assignment keeps its child, actor and basis.
//
// The acceptance writes the intent before it stops anything. A process that dies before
// the stop returns leaves the intent beside a live child. Reconciliation may only clear
// such an intent: starting another child would give one assignment two credentials, and
// clearing a different assignment's intent would lose a stop that still has to happen.
// `liveIntentOnly` is the guard; without it reconciliation starts a second child.
module stopIntentLiveCase {
  const liveIntentOnly: bool
  type Assignment = { actor: int, queuedIn: int, basis: int }
  type Child = { key: int, session: int, queuedIn: int, ended: bool }
  type Intent = { key: int, session: int, queuedIn: int }
  var state: {
    assignment: Assignment, children: Set[Child], intents: Set[Intent],
    interrupted: bool, duplicated: bool, reconciled: bool,
  }
  pure def live(children: Set[Child], session: int, queuedIn: int): bool =
    children.exists(child => child.session == session and child.queuedIn == queuedIn and not(child.ended))
  pure val kept: Assignment = { actor: 1, queuedIn: 10, basis: 7 }
  pure val first: Intent = { key: 1, session: 1, queuedIn: 10 }
  pure val second: Intent = { key: 2, session: 1, queuedIn: 10 }
  action init = state' = {
    assignment: kept, children: Set({ key: 1, session: 1, queuedIn: 10, ended: false }),
    intents: Set(), interrupted: false, duplicated: false, reconciled: false,
  }
  // The intent is written, then the process dies before the stop returns.
  action writeStop = all {
    state.children.size() == 1, live(state.children, 1, 10), state.intents.size() == 0,
    not(state.interrupted),
    state' = { ...state, intents: Set(first), interrupted: true },
  }
  // A retrying process writes the same intent again: duplicate work, same assignment.
  action duplicateStop = all {
    state.interrupted, state.intents.size() == 1, not(state.duplicated),
    state' = { ...state, intents: state.intents.union(Set(second)), duplicated: true },
  }
  action reconcile = {
    nondet intent = state.intents.oneOf()
    val remaining = state.intents.exclude(Set(intent))
    all {
      live(state.children, intent.session, intent.queuedIn),
      if (liveIntentOnly)
        state' = { ...state, intents: remaining, interrupted: remaining.size() > 0, reconciled: true }
      else
        state' = { ...state, intents: remaining, interrupted: false, reconciled: true,
          children: state.children.union(Set({ key: 9, session: intent.session,
            queuedIn: intent.queuedIn, ended: false })) },
    }
  }
  action step = any { writeStop, duplicateStop, reconcile, state' = state }
  // The assignment and its one child are untouched; an unresolved intent exists exactly
  // while the process still owns the interrupted stop.
  val Safety = state.assignment == kept and state.children.size() == 1 and
    state.interrupted == (state.intents.size() > 0)
  // The ordinary crash: one intent, one live child, cleared without a second child.
  val Success = state.reconciled and not(state.interrupted) and not(state.duplicated) and
    state.intents.size() == 0 and state.children.size() == 1
  // The duplicate fault: two intents for the same assignment, both cleared, one child.
  val Fault = state.reconciled and state.duplicated and not(state.interrupted) and
    state.intents.size() == 0 and state.children.size() == 1
}
module stopIntentLive {
  import stopIntentLiveCase(liveIntentOnly = true).* from "./stopIntentLive"
}
module stopIntentLiveMutant {
  import stopIntentLiveCase(liveIntentOnly = false).* from "./stopIntentLive"
}
