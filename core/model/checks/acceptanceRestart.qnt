// An acceptance stops the open recheck's child before it appends. If the process dies
// between the confirmed stop and the append, the restart gives the same assignment exactly
// one fresh child and appends nothing: no release and no `back`, the old guidance stays
// accepted, and the owner's acceptance can still run.
// `singleReplacement` is the guard: without it the restart starts two children.
module acceptanceRestartCase {
  const singleReplacement: bool
  type Version = V2 | V3
  type Assignment = Waiting | Assigned
  type Child = Running | Stopped | None
  type Phase = Reviewing | Working | Done
  type Move = Accepted | Released | Back
  var state: {
    phase: Phase, accepted: Version, assignment: Assignment, child: Child,
    journal: List[Move], replaced: int, crashed: bool, interrupted: bool,
  }
  action init = state' = {
    phase: Reviewing, accepted: V2, assignment: Assigned, child: Running,
    journal: [], replaced: 0, crashed: false, interrupted: false,
  }
  // The review's ordinary Back judgement returns the task to work.
  action back = all {
    state.phase == Reviewing, state.accepted == V2, state.assignment == Assigned,
    state.child == Running, not(state.crashed),
    state' = { ...state, phase: Working, assignment: Waiting, child: None, journal: [Back] },
  }
  // The stop is confirmed and the run record removed; the process dies before the append.
  action stopCrash = all {
    state.phase == Reviewing, state.accepted == V2, state.assignment == Assigned,
    state.child == Running, not(state.crashed),
    state' = { ...state, child: Stopped, interrupted: true, crashed: true },
  }
  // The restart gives the same assignment a fresh child and appends no release and no back.
  action replace = all {
    state.interrupted, state.assignment == Assigned, state.child == Stopped,
    state' = { ...state, child: Running, interrupted: false,
      replaced: state.replaced + (if (singleReplacement) 1 else 2) },
  }
  // The acceptance commits on the read the journal held: stop, accept V3, release.
  action accept = all {
    state.phase == Reviewing, state.accepted == V2, state.assignment == Assigned,
    state.child == Running, not(state.interrupted),
    state' = { ...state, accepted: V3, assignment: Waiting, child: Stopped,
      journal: state.journal.concat([Accepted, Released]) },
  }
  // The released review takes its one fresh child; the replacement review completes on V3.
  action dispatch = all {
    state.phase == Reviewing, state.accepted == V3, state.assignment == Waiting, state.child == Stopped,
    state' = { ...state, assignment: Assigned, child: Running },
  }
  action report = all {
    state.phase == Reviewing, state.accepted == V3, state.assignment == Assigned,
    state.child == Running,
    state' = { ...state, phase: Done, assignment: Waiting, child: None },
  }
  action step = any { back, stopCrash, replace, accept, dispatch, report, state' = state }
  val Safety = all {
    state.replaced <= 1,  // one assignment, one replacement
    // An uninterrupted review is assigned exactly while its child runs.
    (not(state.interrupted) and state.phase == Reviewing) implies
      ((state.child == Running) == (state.assignment == Assigned)),
    // The restart appends nothing and keeps the old guidance accepted until the retry.
    state.interrupted implies (state.accepted == V2 and state.journal == []),
    (state.crashed and state.accepted == V2) implies state.journal == [],
    // Only the committed acceptance appends, and it never appends a back.
    state.accepted == V3 implies state.journal == [Accepted, Released],
    state.crashed implies state.journal.select(move => move == Back).length() == 0,
    state.phase == Done implies (state.accepted == V3 and state.journal == [Accepted, Released]),
    state.phase == Working implies (state.accepted == V2 and state.journal == [Back]),
  }
  val Success = state.phase == Done and state.accepted == V3 and not(state.crashed)
  // Reconciled with one replacement, then the acceptance ran and the recheck completed on V3.
  val Fault = state.phase == Done and state.accepted == V3 and state.crashed and state.replaced == 1
}
module acceptanceRestart { import acceptanceRestartCase(singleReplacement = true).* from "./acceptanceRestart" }
// Two children for one assignment: the restart duplicated the replacement.
module acceptanceRestartMutant { import acceptanceRestartCase(singleReplacement = false).* from "./acceptanceRestart" }
