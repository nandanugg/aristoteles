// Recheck Done work when accepted guidance changes.
//
// One Done artifact carries the prompt outcomes judged under `V1`. Accepting an
// applicable edit (`V2`/`V3`) reopens the artifact for the changed criteria and keeps
// the outcome whose criterion did not change. An unrelated edit at another tier leaves
// the work Done. A newer accepted version while the recheck is still in review makes
// the old basis stale: a delayed report on it is refused, the engine replaces the
// basis after disposition, and only the current criteria can reach Done.
//
// `exactBasis` is the guard that a report belongs to the exact artifact and basis now
// pinned. Dropping it lets a delayed old report close the task with stale outcomes.
module guidanceChangesCase {
  type Version = V1 | V2 | V3 | Unrelated
  type Criterion = R1 | R2 | R3 | S1
  type Basis = Old | Recheck(Version)
  type Phase = Done | ReadyToReview | Reviewing

  const exactBasis: bool

  pure val artifact: List[Criterion] = [R1, S1]
  pure def current(version: Version): List[Criterion] = match version {
    | V1 => [R1, S1]
    | V2 => [R2, S1]
    | V3 => [R3, S1]
    | Unrelated => [R1, S1]
  }
  pure def unaffected(version: Version): List[Criterion] = [S1]

  var state: {
    phase: Phase,
    accepted: Version,
    basis: Basis,
    outcomes: List[Criterion],
    superseded: bool,
    refused: bool,
  }

  action init = {
    state' = { phase: Done, accepted: V1, basis: Old, outcomes: artifact,
      superseded: false, refused: false }
  }
  // The owner accepts an applicable Direction revision.
  action acceptApplicable = all {
    state.phase == Done, state.accepted == V1,
    state' = { ...state, accepted: V2, phase: ReadyToReview, basis: Recheck(V2),
      outcomes: unaffected(V2) }
  }
  // An edit at another tier changes no criterion of this artifact.
  action acceptUnrelated = all {
    state.phase == Done, state.accepted == V1,
    state' = { ...state, accepted: Unrelated }
  }
  action startReview = all {
    state.phase == ReadyToReview, state.basis == Recheck(state.accepted),
    state' = { ...state, phase: Reviewing }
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
    state.phase == Reviewing, state.accepted == V3, state.basis == Recheck(V2),
    state' = { ...state, phase: ReadyToReview, basis: Recheck(V3), outcomes: unaffected(V3) }
  }
  // The fresh child reports only the changed criteria.
  action reportNew = all {
    state.phase == Reviewing, state.basis == Recheck(state.accepted),
    state' = { ...state, phase: Done, outcomes: current(state.accepted) }
  }
  action step = any { acceptApplicable, acceptUnrelated, startReview, supersede, reportOld, replace, reportNew, state' = state }

  val Safety = state.phase != Done or state.outcomes == current(state.accepted)

  // The applicable acceptance reopens only the changed criterion and closes Done.
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == [R2, S1]
  // The unrelated edit leaves the old accepted artifact exactly as it was.
  val OtherTier = state.phase == Done and state.accepted == Unrelated and state.outcomes == artifact
  // The superseding edit refuses the old report, replaces the basis and returns Done.
  val Fault = state.superseded and state.refused and state.phase == Done and
    state.accepted == V3 and state.outcomes == [R3, S1]
  // The delayed old report is refused while the review keeps its old basis.
  val StaleRefused = state.refused and state.phase == Reviewing and state.basis == Recheck(V2)
}

module guidanceChanges { import guidanceChangesCase(exactBasis = true).* from "./guidanceChanges" }
module guidanceChangesMutant { import guidanceChangesCase(exactBasis = false).* from "./guidanceChanges" }
