// An acceptance while a recheck of the same task is open supersedes that recheck.
//
// A Done artifact proved R1 and S1 under V1. Accepting V2 opens one recheck that asks for R2
// and keeps S1. Before that review finishes, V3 is accepted. The acceptance releases the open
// review (an assigned fresh child is stopped first, under the executor rule), discards its
// pending result as stale, and dispatches exactly one new recheck whose to-check list is
// computed against the newest guidance: R3 is new, S1 is still proved, so only R3 is asked
// again. A late report from the released review is refused.
//
// `supersedeAtAccept` is the one guard: without it the acceptance keeps the old basis and its
// old to-check list, so the stale review would close Done on guidance that is gone.
module recheckSupersedeCase {
  const supersedeAtAccept: bool
  type Version = V1 | V2 | V3
  type Criterion = R1 | R2 | R3 | S1
  type Open = Waiting | Assigned | Stopped
  type Phase = ReadyToReview | Reviewing | Done
  type Basis = { version: Version, toCheck: List[Criterion] }
  var state: {
    phase: Phase,
    accepted: Version,
    basis: Basis,
    review: Open,
    pending: bool,
    outcomes: List[Criterion],
    superseded: bool,
    refused: bool,
  }

  // The criteria the Done artifact proved before the first acceptance.
  pure val proved = [R1, S1]
  pure def member(criterion: Criterion, list: List[Criterion]): bool =
    list.foldl(false, (found, entry) => found or entry == criterion)
  pure def current(version: Version): List[Criterion] = match version {
    | V1 => [R1, S1]
    | V2 => [R2, S1]
    | V3 => [R3, S1]
  }
  // Everything the newest guidance asks that the Done outcomes do not name.
  pure def changed(version: Version): List[Criterion] =
    current(version).foldl([], (toCheck, criterion) =>
      if (member(criterion, proved)) toCheck else toCheck.append(criterion))

  action init = state' = {
    phase: Reviewing, accepted: V2, basis: { version: V2, toCheck: changed(V2) },
    review: Waiting, pending: false, outcomes: proved, superseded: false, refused: false,
  }
  // A fresh review child takes the open recheck.
  action takeReview = all {
    state.phase == Reviewing, state.review == Waiting,
    state' = { ...state, review: Assigned },
  }
  // A newer acceptance arrives while the recheck is open. A waiting review is released at
  // once; an assigned fresh child is stopped first and the stop's append releases it.
  action acceptV3 = all {
    state.phase == Reviewing, state.accepted == V2, not(state.pending),
    if (supersedeAtAccept and state.review != Assigned)
      state' = { ...state, phase: ReadyToReview, accepted: V3,
        basis: { version: V3, toCheck: changed(V3) }, review: Waiting, superseded: true }
    else if (supersedeAtAccept)
      state' = { ...state, accepted: V3, pending: true, superseded: true }
    else
      state' = { ...state, accepted: V3 },
  }
  // The executor stops the assigned fresh child; that append releases the review and
  // dispatches the one new recheck against the newest guidance.
  action stopReview = all {
    state.review == Assigned, state.accepted == V3, state.pending,
    if (supersedeAtAccept)
      state' = { ...state, phase: ReadyToReview,
        basis: { version: V3, toCheck: changed(V3) }, review: Waiting,
        pending: false, superseded: true }
    else
      state' = { ...state, review: Stopped, pending: false },
  }
  // The released review reports on its old basis: refused, never merged.
  action lateReport = all {
    state.superseded, state.accepted == V3,
    state' = { ...state, refused: true },
  }
  action startReview = all {
    state.phase == ReadyToReview, state.review == Waiting,
    state' = { ...state, phase: Reviewing },
  }
  // The replacement review reports exactly the newest to-check list.
  action reportDone = all {
    state.phase == Reviewing,
    state.basis == { version: state.accepted, toCheck: changed(state.accepted) },
    state' = { ...state, phase: Done, outcomes: current(state.accepted) },
  }
  action step = any { takeReview, acceptV3, stopReview, lateReport, startReview, reportDone, state' = state }

  val Safety = all {
    // No stale outcome survives: the Done outcomes are exactly the current criteria.
    (state.phase == Done) implies state.outcomes == current(state.accepted),
    // A dispatched check list is always the newest changed/new list, never an old one.
    state.basis.toCheck == changed(state.basis.version),
    match state.phase {
    | ReadyToReview => state.review == Waiting and
        state.basis == { version: state.accepted, toCheck: changed(state.accepted) }
    | Reviewing => state.basis == { version: state.accepted, toCheck: changed(state.accepted) } or
        (state.accepted == V3 and state.pending and state.review == Assigned)
    | Done => true
    },
    // An acceptance that reached its stop append leaves no review on the old basis.
    (state.accepted == V3 and not(state.pending) and state.phase == Reviewing) implies
      state.basis == { version: V3, toCheck: changed(V3) },
  }
  // The ordinary V2 recheck completes on V2.
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == current(V2)
  // The superseding acceptance refuses the released review's report and keeps one new recheck.
  val Fault = state.superseded and state.refused and state.phase == ReadyToReview and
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
