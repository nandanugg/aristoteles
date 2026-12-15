// A staff check is allowed only on a Live or Paused session and never moves its phase.
//
// `lineGate` is the guard: the check action reads the session line's SessionCheck self-loop.
// Without it a check can be recorded on an Ended session too, and Safety fails.
//
// The phase is kept as an id so the checks map stays a plain int-keyed map: TLC cannot
// update a map keyed by a sum type (`Operator EXCEPT cannot be applied`).
//
// Registered check (human intervention, duplicate).
module sessionCheckCase {
  import lines.* from "../lines"
  import people.* from "../people"
  const lineGate: bool
  pure val livePhase: int = 1
  pure val pausedPhase: int = 2
  pure val endedPhase: int = 3
  pure val phases: Set[int] = Set(livePhase, pausedPhase, endedPhase)
  pure def sessionPhase(id: int): SessionKey =
    if (id == livePhase) Live(NoPayload)
    else if (id == pausedPhase) Paused(NoPayload)
    else Ended(NoPayload)
  var state: {
    phase: int,
    checks: int -> Set[int],
    refused: bool,
  }
  action init = state' = {
    phase: livePhase,
    checks: phases.mapBy(id => Set()),
    refused: false,
  }
  // Pause, resume and end follow the session line's SessionNext edges.
  action move = {
    nondet dest = phases.oneOf()
    all {
      allows(sessionLine, sessionPhase(state.phase), SessionNext, sessionPhase(dest)),
      state' = { ...state, phase: dest },
    }
  }
  // A check is recorded only where the session line allows its self-loop.
  action recordCheck = {
    nondet tag = Set(1, 2, 3, 4, 5).oneOf()
    val allowed = allows(sessionLine, sessionPhase(state.phase), SessionCheck, sessionPhase(state.phase))
    all {
      if (lineGate and not(allowed))
        state' = { ...state, refused: true }
      else
        state' = { ...state, checks: state.checks.set(state.phase,
          state.checks.get(state.phase).union(Set(tag))) }
    }
  }
  action step = any { move, recordCheck, state' = state }
  val Safety = phases.forall(id =>
    id == livePhase or id == pausedPhase or state.checks.get(id).size() == 0)
  val Success = state.checks.get(livePhase).size() > 0 and
    state.checks.get(pausedPhase).size() > 0 and not(state.refused)
  val Fault = state.refused and state.checks.get(endedPhase).size() == 0
}
module sessionCheck {
  import sessionCheckCase(lineGate = true).* from "./sessionCheck"
}
module sessionCheckMutant {
  import sessionCheckCase(lineGate = false).* from "./sessionCheck"
}
