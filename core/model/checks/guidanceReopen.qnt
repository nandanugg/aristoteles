// Only related accepted guidance reopens Done work.
//
// An accepted edit at another tier changes no criterion of the artifact, so the task
// stays Done with its recorded outcomes. `related` is the guard that ignores an
// unrelated acceptance; dropping it reopens the task against guidance that does not
// apply to its artifact.
module guidanceReopenCase {
  const related: bool
  type Version = V1 | V2 | Unrelated
  type Criterion = R1 | R2 | S1
  type Basis = Old | Recheck(Version)
  type Phase = Done | ReadyToReview | Reviewing
  var state: { phase: Phase, accepted: Version, basis: Basis, outcomes: List[Criterion], ignored: bool }

  pure val artifact: List[Criterion] = [R1, S1]
  pure def current(version: Version): List[Criterion] = match version {
    | V1 => artifact
    | V2 => [R2, S1]
    | Unrelated => artifact
  }

  action init = {
    state' = { phase: Done, accepted: V1, basis: Old, outcomes: artifact, ignored: false }
  }
  action accept = {
    nondet version = Set(V2, Unrelated).oneOf()
    all { state.phase == Done, state.accepted == V1,
      state' = if (version == V2)
          { ...state, accepted: V2, phase: ReadyToReview, basis: Recheck(V2), outcomes: [S1] }
        else if (related) { ...state, accepted: Unrelated, ignored: true }
        else { ...state, accepted: Unrelated, phase: ReadyToReview, basis: Recheck(Unrelated),
          outcomes: artifact } }
  }
  action startReview = all {
    state.phase == ReadyToReview, state.basis == Recheck(state.accepted),
    state' = { ...state, phase: Reviewing }
  }
  action report = all {
    state.phase == Reviewing, state.basis == Recheck(state.accepted),
    state' = { ...state, phase: Done, outcomes: current(state.accepted) }
  }
  action step = any { accept, startReview, report, state' = state }

  val Safety = all {
    (state.phase == Done) implies state.outcomes == current(state.accepted),
    (state.phase == ReadyToReview or state.phase == Reviewing) implies state.accepted == V2,
  }
  // The applicable acceptance opens a recheck on the changed criteria.
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == [R2, S1]
  // The unrelated acceptance leaves the old artifact exactly as it was.
  val Fault = state.accepted == Unrelated and state.ignored and state.phase == Done and
    state.outcomes == artifact
}
module guidanceReopen { import guidanceReopenCase(related = true).* from "./guidanceReopen" }
module guidanceReopenMutant { import guidanceReopenCase(related = false).* from "./guidanceReopen" }
