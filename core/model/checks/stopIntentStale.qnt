// A stale acceptance stop intent whose assignment is gone (released, replaced or
// complete) starts no child, releases nothing and is cleared.
//
// The intent outlives the process that wrote it, but so does the append: the acceptance
// released the group, replaced the member or finished the review before the crash. On
// restart the intent's own assignment no longer exists, so reconciliation may only clear
// it. `assignmentMatches` is the guard: act only while the intent's session, actor and
// entry still name an Assigned review. Without it a stale intent starts a child for
// whatever review is there now and releases it again.
module stopIntentStaleCase {
  const assignmentMatches: bool
  type Gone = Released | Replaced | Complete
  type Phase = Waiting(int) | Done
  type Child = { key: int, session: int, queuedIn: int, ended: bool }
  type Intent = { key: int, session: int, queuedIn: int }
  var state: {
    gone: Gone, phase: Phase, children: Set[Child], intents: Set[Intent],
    released: List[int], pending: bool, reconciled: bool,
  }
  pure def after(gone: Gone): Phase = if (gone == Complete) Done
    else if (gone == Released) Waiting(20) else Waiting(21)
  action init = {
    nondet gone = Set(Released, Replaced, Complete).oneOf()
    state' = {
      gone: gone, phase: after(gone), children: Set(),
      intents: Set({ key: 1, session: 1, queuedIn: 10 }), released: [],
      pending: true, reconciled: false,
    }
  }
  action reconcile = {
    nondet intent = state.intents.oneOf()
    all {
      state.pending,
      if (assignmentMatches)
        state' = { ...state, intents: Set(), pending: false, reconciled: true }
      else
        state' = { ...state, intents: Set(), pending: false, reconciled: true,
          children: state.children.union(Set({ key: 9, session: intent.session,
            queuedIn: intent.queuedIn, ended: false })),
          released: state.released.append(1), phase: Waiting(10) },
    }
  }
  action step = any { reconcile, state' = state }
  // A stale intent starts nothing, releases nothing, keeps the phase and is cleared.
  val Safety = state.children.size() == 0 and state.released.length() == 0 and
    state.phase == after(state.gone) and (not(state.pending) or state.intents.size() <= 1) and
    (not(state.reconciled) or state.intents.size() == 0)
  // The released member: the recheck waits again at its own newer entry.
  val Success = state.reconciled and not(state.pending) and state.gone == Released and
    state.phase == Waiting(20) and state.intents.size() == 0
  // The replaced or completed assignment: the stale intent is still only cleared.
  val Fault = state.reconciled and not(state.pending) and
    (state.gone == Replaced or state.gone == Complete) and state.intents.size() == 0 and
    state.children.size() == 0 and state.released.length() == 0
}
module stopIntentStale {
  import stopIntentStaleCase(assignmentMatches = true).* from "./stopIntentStale"
}
module stopIntentStaleMutant {
  import stopIntentStaleCase(assignmentMatches = false).* from "./stopIntentStale"
}
