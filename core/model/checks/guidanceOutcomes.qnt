// A recheck judges only the changed criteria and keeps the unaffected outcomes.
//
// The accepted edit removes `R1` and adds `R2` while `S1` is unchanged. The recheck
// starts with the unaffected outcome carried. `keepUnaffected` is the guard that carries
// it; dropping it closes the task with only the changed criterion and loses the
// unchanged judgment.
module guidanceOutcomesCase {
  const keepUnaffected: bool
  type Version = V1 | V2
  type Criterion = R1 | R2 | S1
  type Basis = Old | Recheck(Version)
  type Phase = Done | ReadyToReview | Reviewing
  var state: { phase: Phase, accepted: Version, basis: Basis, outcomes: List[Criterion] }

  pure val artifact: List[Criterion] = [R1, S1]
  pure def current(version: Version): List[Criterion] = match version {
    | V1 => artifact
    | V2 => [R2, S1]
  }

  action init = {
    state' = { phase: Done, accepted: V1, basis: Old, outcomes: artifact }
  }
  action accept = all {
    state.phase == Done, state.accepted == V1,
    state' = { ...state, accepted: V2, phase: ReadyToReview, basis: Recheck(V2),
      outcomes: if (keepUnaffected) [S1] else [] }
  }
  action startReview = all {
    state.phase == ReadyToReview, state.basis == Recheck(V2),
    state' = { ...state, phase: Reviewing }
  }
  // The fresh child reports only the changed criterion.
  action report = all {
    state.phase == Reviewing, state.basis == Recheck(V2),
    state' = { ...state, phase: Done, outcomes: [R2].concat(state.outcomes) }
  }
  action step = any { accept, startReview, report, state' = state }

  val Safety = all {
    (state.phase == Done) implies state.outcomes == current(state.accepted),
    (state.phase == ReadyToReview or state.phase == Reviewing) implies state.outcomes == [S1],
  }
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == [R2, S1]
  // The applicable edit opens the recheck with the unaffected outcome carried.
  val Fault = state.phase == ReadyToReview and state.basis == Recheck(V2) and state.outcomes == [S1]
}
module guidanceOutcomes { import guidanceOutcomesCase(keepUnaffected = true).* from "./guidanceOutcomes" }
module guidanceOutcomesMutant { import guidanceOutcomesCase(keepUnaffected = false).* from "./guidanceOutcomes" }
