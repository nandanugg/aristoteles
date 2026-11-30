// An acceptance while a recheck of the same task is open supersedes that recheck.
//
// A Done artifact proved R1 and S1 under V1. Accepting V2 opens one recheck that asks for R2
// and keeps S1. Before that review finishes, V3 is accepted. The acceptance validates the
// exact move, read and companions first, stops the open review's provider child (the app
// confirms its process stopped, under the executor rule) and releases it in the same flow:
// one new recheck is dispatched whose to-check list is computed against the newest guidance,
// so R3 is new, S1 is still proved, and only R3 is asked again. A prompt-only review then
// takes its ordinary empty outcome list into the queue, where `takeReview` assigns it. A
// stale acceptance is refused before any stop, so the review keeps its provider child. A
// late report from the released review is refused.
//
// The stop and the append are not atomic: a process that dies between them leaves the review
// Assigned with its child Stopped and the old guidance accepted. `recoverGuard` is the
// restart's reconciliation: the same assignment receives a fresh child, so no review stays
// Assigned under a dead credential and the acceptance can run again. Without the guard the
// restart marks the process booted but leaves the assignment under its stale stopped child,
// and nothing can report on it.
//
// `Success` is the recovered V2 recheck completing on its own guidance; `Fault` is the
// recovered assignment then accepting V3, refusing the released report, and completing the
// replacement. Both require the restart.
module recheckSupersedeCase {
  const recoverGuard: bool
  type Version = V1 | V2 | V3
  type Criterion = R1 | R2 | R3 | S1
  type Open = Waiting | Assigned
  type Phase = ReadyToReview | Reviewing | Done
  type Child = None | Running | Stopped
  type Basis = { version: Version, toCheck: List[Criterion] }
  var state: {
    phase: Phase, accepted: Version, basis: Basis, review: Open, child: Child,
    outcomes: List[Criterion], stopping: bool, superseded: bool, refused: bool, preflight: bool,
    interrupted: bool, booted: bool, recovered: bool,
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
    review: Waiting, child: None, outcomes: proved, stopping: false, superseded: false,
    refused: false, preflight: false, interrupted: false, booted: false, recovered: false,
  }
  // A fresh review child takes a waiting review, whether it never had one or lost it.
  action takeReview = all {
    state.phase == Reviewing, state.review == Waiting, state.child != Running,
    state' = { ...state, review: Assigned, child: Running },
  }
  // A stale acceptance fails validation before any stop: the assignment and its provider child stay.
  action refuseStale = all {
    state.phase == Reviewing, state.review == Assigned, state.child == Running,
    state.accepted == V2, not(state.superseded), not(state.stopping),
    state' = { ...state, preflight: true },
  }
  // The valid acceptance confirms the stop of the assigned provider child first.
  action stopForAccept = all {
    state.phase == Reviewing, state.accepted == V2, state.review == Assigned, state.child == Running,
    not(state.superseded), not(state.stopping),
    state' = { ...state, child: Stopped, stopping: true },
  }
  // The acceptance append commits both the new basis and the release of the review.
  action completeAccept = all {
    state.stopping, not(state.interrupted),
    state' = { ...state, phase: ReadyToReview, accepted: V3,
      basis: { version: V3, toCheck: changed(V3) }, review: Waiting, child: Stopped,
      superseded: true, stopping: false },
  }
  // The process died after the confirmed stop and before the append: the journal still holds
  // the old acceptance and the assignment, while the provider child is gone.
  action interruptedAtStop = all {
    state.stopping, not(state.interrupted),
    state' = { ...state, stopping: false, interrupted: true, booted: false },
  }
  // The restart finds the Assigned review without its live child and gives the same
  // assignment a fresh one; nothing is released on a basis the journal never accepted.
  action restart = all {
    state.interrupted, not(state.booted),
    if (recoverGuard)
      state' = { ...state, child: Running, interrupted: false, booted: true, recovered: true }
    else
      state' = { ...state, booted: true },
  }
  // A prompt-only replacement takes its empty outcome list in the ordinary advancement: the
  // review waits in the queue on the newest basis, with no command run to wait for.
  action advance = all {
    state.phase == ReadyToReview, state.review == Waiting, state.child == Stopped,
    state' = { ...state, phase: Reviewing },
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
    takeReview, refuseStale, stopForAccept, completeAccept, interruptedAtStop, restart, advance,
    lateReport, reportDone, state' = state,
  }

  val Safety = all {
    // Only the crash boundary before the restart holds an Assigned review without a live
    // child. Once the restart ran, recovery must have given the same assignment a child.
    state.interrupted implies (not(state.booted) and state.review == Assigned and state.child == Stopped),
    // The confirmed stop is a short boundary of the acceptance append: the review is still
    // assigned and its child is already stopped, never the other way round.
    state.stopping implies (state.review == Assigned and state.child == Stopped),
    // Everywhere else a provider child exists exactly while the review is assigned.
    (not(state.interrupted) and not(state.stopping) and state.phase != Done) implies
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
  // The V2 recheck was interrupted at the stop and the restart gave the same assignment a
  // fresh child, which completed on V2.
  val Success = state.recovered and state.phase == Done and state.accepted == V2 and
    state.outcomes == current(V2)
  // The stale acceptance was refused, the recovered assignment then accepted V3, the released
  // report was refused, and the replacement completed on the newest guidance.
  val Fault = state.recovered and state.superseded and state.refused and state.phase == Done and
    state.accepted == V3 and state.outcomes == current(V3)
}
module recheckSupersede {
  import recheckSupersedeCase(recoverGuard = true).* from "./recheckSupersede"
}
module recheckSupersedeMutant {
  import recheckSupersedeCase(recoverGuard = false).* from "./recheckSupersede"
}
