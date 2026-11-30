// An acceptance while a recheck of the same task is open supersedes that recheck.
//
// A Done artifact proved R1 and S1 under V1. Accepting V2 opens one recheck that asks for R2
// and keeps S1. Before that review finishes, V3 is accepted. The acceptance validates the
// exact move, read and companions first, then stops the open review's provider child (the app
// confirms its process stopped, under the executor rule) and releases it in the same flow: one
// new recheck is dispatched whose to-check list is computed against the newest guidance, so R3
// is new, S1 is still proved, and only R3 is asked again. A prompt-only review then takes its
// ordinary empty outcome list into the queue, where `takeReview` assigns it. A stale
// acceptance is refused before any stop, so the review keeps its provider child. A late report
// from the released review is refused.
//
// The stop and the append are not atomic: a process that dies between them leaves the review
// Assigned with its child Stopped and the old guidance accepted. `recover` is the restart's
// reconciliation: the same assignment receives a fresh child, so no review stays Assigned
// under a dead credential and the acceptance can run again.
//
// `supersedeAtAccept` is the one guard: without it the acceptance keeps the old basis and its
// old to-check list, so the stale review would close Done on guidance that is gone.
module recheckSupersedeCase {
  const supersedeAtAccept: bool
  type Version = V1 | V2 | V3
  type Criterion = R1 | R2 | R3 | S1
  type Open = Waiting | Assigned
  type Phase = ReadyToReview | Reviewing | Done
  type Child = None | Running | Stopped
  type Basis = { version: Version, toCheck: List[Criterion] }
  var state: {
    phase: Phase, accepted: Version, basis: Basis, review: Open, child: Child,
    outcomes: List[Criterion], superseded: bool, refused: bool, preflight: bool,
    interrupted: bool, recovered: bool,
  }

  pure val proved = [R1, S1]
  pure def member(criterion: Criterion, list: List[Criterion]): bool =
    list.foldl(false, (found, entry) => found or entry == criterion)
  pure def current(version: Version): List[Criterion] = match version {
    | V1 => [R1, S1]
    | V2 => [R2, S1]
    | V3 => [R3, S1]
  }
  pure def changed(version: Version): List[Criterion] =  // newest criteria the Done outcomes lack
    current(version).foldl([], (toCheck, criterion) =>
      if (member(criterion, proved)) toCheck else toCheck.append(criterion))

  action init = state' = {
    phase: Reviewing, accepted: V2, basis: { version: V2, toCheck: changed(V2) },
    review: Waiting, child: None, outcomes: proved, superseded: false, refused: false, preflight: false,
    interrupted: false, recovered: false,
  }
  // A fresh review child takes a waiting review, whether it never had one or lost it.
  action takeReview = all {
    state.phase == Reviewing, state.review == Waiting, state.child != Running,
    state' = { ...state, review: Assigned, child: Running },
  }
  // A stale acceptance fails validation before any stop: the assignment and its provider child stay.
  action refuseStale = all {
    state.phase == Reviewing, state.review == Assigned, state.child == Running,
    state.accepted == V2, not(state.superseded),
    state' = { ...state, preflight: true },
  }
  // A newer acceptance validates first, then stops the assigned provider child and releases
  // the recheck in one flow: there is no state between the stop and the replacement.
  action acceptV3 = all {
    state.phase == Reviewing, state.accepted == V2, state.review == Assigned, state.child == Running,
    if (supersedeAtAccept)
      state' = { ...state, phase: ReadyToReview, accepted: V3,
        basis: { version: V3, toCheck: changed(V3) }, review: Waiting, child: Stopped, superseded: true }
    else
      state' = { ...state, accepted: V3 },
  }
  // A prompt-only replacement takes its empty outcome list in the ordinary advancement: the
  // review waits in the queue on the newest basis, with no command run to wait for.
  action advance = all {
    state.phase == ReadyToReview, state.review == Waiting, state.child == Stopped,
    state' = { ...state, phase: Reviewing },
  }
  // The process died after the confirmed stop and before the append: the journal still holds
  // the old acceptance and the assignment, while the provider child is gone.
  action interruptedAtStop = all {
    state.phase == Reviewing, state.accepted == V2, state.review == Assigned, state.child == Running,
    not(state.superseded),
    state' = { ...state, child: Stopped, interrupted: true },
  }
  // The restart finds the Assigned review without its child and gives the same assignment a
  // fresh one; nothing is released on a basis the journal never accepted.
  action recover = all {
    state.interrupted, state.review == Assigned, state.child == Stopped,
    state' = { ...state, child: Running, interrupted: false, recovered: true },
  }
  // The released review reports on its old basis: refused, never merged.
  action lateReport = all {
    state.superseded, state.accepted == V3, state.child == Stopped, not(state.refused),
    state' = { ...state, refused: true },
  }
  // The replacement review reports exactly the newest to-check list.
  action reportDone = all {
    state.phase == Reviewing, state.review == Assigned, state.child == Running,
    state.basis == { version: state.accepted, toCheck: changed(state.accepted) },
    state' = { ...state, phase: Done, review: Waiting, child: None, outcomes: current(state.accepted) },
  }
  action step = any {
    takeReview, refuseStale, acceptV3, advance, interruptedAtStop, recover, lateReport, reportDone,
    state' = state,
  }

  val Safety = all {
    // Only the crash boundary holds an Assigned review without a live child, and the restart
    // recovers it; everywhere else a provider child exists exactly while the review is assigned.
    state.interrupted implies (state.review == Assigned and state.child == Stopped),
    (not(state.interrupted) and state.phase != Done) implies
      ((state.child == Running) == (state.review == Assigned)),
    state.child == Running implies state.phase == Reviewing,
    // The superseding acceptance stopped the released child before the recheck was dispatched;
    // a refused acceptance never did. A recovered assignment keeps its old accepted guidance.
    state.phase == ReadyToReview implies (state.child == Stopped and state.accepted == V3),
    state.preflight implies (state.accepted == V2 or state.superseded),
    state.phase == Done implies (state.review == Waiting and state.child == None),
    // No stale outcome survives: the Done outcomes are exactly the current criteria.
    (state.phase == Done) implies state.outcomes == current(state.accepted),
    // A dispatched check list is always the newest changed/new list, never an old one.
    state.basis.toCheck == changed(state.basis.version),
    match state.phase {
    | ReadyToReview => state.basis == { version: state.accepted, toCheck: changed(state.accepted) }
    | Reviewing => state.basis == { version: state.accepted, toCheck: changed(state.accepted) }
    | Done => true
    },
  }
  // The ordinary V2 recheck completes on V2.
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == current(V2)
  // The stale acceptance was refused, the valid one stopped the child, and the released
  // review's report is refused: one new recheck waits in the queue on the newest list.
  val Fault = state.preflight and state.superseded and state.refused and state.basis == { version: V3, toCheck: changed(V3) } and
    state.review == Waiting and (state.phase == ReadyToReview or state.phase == Reviewing)
  // The interruption was detected on restart and the same assignment got a fresh child.
  val Interrupted = state.interrupted
  val Recovered = state.recovered and state.child == Running and state.review == Assigned
  // The replacement review completes on the newest guidance.
  val SupersededDone = state.phase == Done and state.accepted == V3 and state.outcomes == current(V3)
}
module recheckSupersede {
  import recheckSupersedeCase(supersedeAtAccept = true).* from "./recheckSupersede"
}
module recheckSupersedeMutant {
  import recheckSupersedeCase(supersedeAtAccept = false).* from "./recheckSupersede"
}
