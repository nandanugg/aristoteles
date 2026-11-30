// A delayed report on an older checked basis is refused.
//
// A Done artifact is reopened under `V2`. A newer acceptance (`V3`) supersedes that basis
// while the old review child is still running. `exactBasis` is the guard that a report
// belongs to the exact artifact and basis now pinned. Dropping it lets the delayed old
// report close the task with outcomes judged under `V2`.
module guidanceChangesCase {
  const exactBasis: bool
  type Version = V2 | V3
  type Criterion = R2 | R3 | S1
  type Basis = Old | Recheck(Version)
  type Phase = ReadyToReview | Reviewing | Done
  var state: {
    phase: Phase,
    accepted: Version,
    basis: Basis,
    outcomes: List[Criterion],
    superseded: bool,
    refused: bool,
  }

  pure def current(version: Version): List[Criterion] = match version {
    | V2 => [R2, S1]
    | V3 => [R3, S1]
  }

  action init = {
    state' = { phase: ReadyToReview, accepted: V2, basis: Recheck(V2), outcomes: [S1],
      superseded: false, refused: false }
  }
  action startReview = all {
    state.phase == ReadyToReview, state.basis == Recheck(state.accepted),
    state' = { ...state, phase: Reviewing }
  }
  // The fresh child reports only the changed criteria.
  action report = all {
    state.phase == Reviewing, state.basis == Recheck(state.accepted),
    state' = { ...state, phase: Done, outcomes: current(state.accepted) }
  }
  // A newer revision is accepted while the old basis is still in review.
  action supersede = all {
    state.phase == Reviewing, state.accepted == V2, state.basis == Recheck(V2),
    state' = { ...state, accepted: V3, superseded: true }
  }
  // The delayed report arrives on the old basis.
  action reportOld = all {
    state.phase == Reviewing, state.basis == Recheck(V2), state.accepted == V3,
    if (exactBasis) state' = { ...state, refused: true }
    else state' = { ...state, phase: Done, outcomes: current(V2) }
  }
  // The old child is disposed and the engine replaces the basis explicitly.
  action replace = all {
    state.phase == Reviewing, state.accepted == V3, state.basis == Recheck(V2), state.refused,
    state' = { ...state, phase: ReadyToReview, basis: Recheck(V3), outcomes: [S1] }
  }
  action step = any { startReview, report, supersede, reportOld, replace, state' = state }

  val Safety = all {
    (state.phase == Done) implies state.outcomes == current(state.accepted),
    match state.phase {
    | ReadyToReview => state.basis == Recheck(state.accepted)
    | Reviewing => state.basis == Recheck(state.accepted) or
        (state.superseded and state.accepted == V3 and state.basis == Recheck(V2))
    | Done => true
    },
  }
  // The ordinary recheck returns Done on its own basis.
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == [R2, S1]
  // The superseding edit refuses the old report and keeps the old basis in review.
  val Fault = state.superseded and state.refused and state.phase == Reviewing and
    state.basis == Recheck(V2)
  // After the explicit replacement the newest criteria reach Done.
  val ReplacedDone = state.phase == Done and state.accepted == V3 and state.outcomes == [R3, S1]
}
module guidanceChanges { import guidanceChangesCase(exactBasis = true).* from "./guidanceChanges" }
module guidanceChangesMutant { import guidanceChangesCase(exactBasis = false).* from "./guidanceChanges" }
