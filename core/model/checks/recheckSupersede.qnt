// An acceptance while a recheck of the same task is open supersedes that recheck.
//
// A Done artifact proved R1 and S1 under V1. Accepting V2 opens one recheck that asks for R2
// and keeps S1. Before that review finishes, V3 is accepted. The acceptance validates the
// exact move, read and companions first, then stops the open review's provider child (the app
// confirms its process stopped, under the executor rule) and releases it in the same flow: one
// new recheck is dispatched whose to-check list is computed against the newest guidance, so R3
// is new, S1 is still proved, and only R3 is asked again. A stale acceptance is refused before
// any stop, so the review keeps its provider child. A late report from the released review is
// refused.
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
  }
  // A fresh review child takes the open recheck.
  action takeReview = all {
    state.phase == Reviewing, state.review == Waiting, state.child == None,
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
  // The released review reports on its old basis: refused, never merged.
  action lateReport = all {
    state.superseded, state.accepted == V3, state.child == Stopped, not(state.refused),
    state' = { ...state, refused: true },
  }
  action startReview = all {
    state.phase == ReadyToReview, state.review == Waiting, state.child == Stopped,
    state' = { ...state, phase: Reviewing, review: Assigned, child: Running },
  }
  // The replacement review reports exactly the newest to-check list.
  action reportDone = all {
    state.phase == Reviewing, state.review == Assigned, state.child == Running,
    state.basis == { version: state.accepted, toCheck: changed(state.accepted) },
    state' = { ...state, phase: Done, review: Waiting, child: None, outcomes: current(state.accepted) },
  }
  action step = any { takeReview, refuseStale, acceptV3, lateReport, startReview, reportDone, state' = state }

  val Safety = all {
    // A provider child exists exactly while the group's review is assigned.
    (state.phase != Done) implies ((state.child == Running) == (state.review == Assigned)),
    state.child == Running implies state.phase == Reviewing,
    // The superseding acceptance stopped the released child before the recheck was dispatched;
    // a refused acceptance never did.
    state.phase == ReadyToReview implies state.child == Stopped,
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
  // review's report is refused: one new recheck waits on the newest list.
  val Fault = state.preflight and state.superseded and state.refused and state.phase == ReadyToReview and
    state.basis == { version: V3, toCheck: changed(V3) } and state.review == Waiting
  // The replacement review completes on the newest guidance.
  val SupersededDone = state.phase == Done and state.accepted == V3 and state.outcomes == current(V3)
}
module recheckSupersede {
  import recheckSupersedeCase(supersedeAtAccept = true).* from "./recheckSupersede"
}
module recheckSupersedeMutant {
  import recheckSupersedeCase(supersedeAtAccept = false).* from "./recheckSupersede"
}
