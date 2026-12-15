// A staff check is allowed only on a Live or Paused session and never moves its phase.
//
// `lineGate` is the guard: the check action reads the session line's SessionCheck self-loop.
// Without it a check can be recorded on an Ended session too, and Safety fails.
//
// Registered check (human intervention, duplicate).
module sessionCheckCase {
  import lines.* from "../lines"
  import people.* from "../people"
  const lineGate: bool
  pure val phases: Set[SessionKey] = Set(Live(NoPayload), Paused(NoPayload), Ended(NoPayload))
  var state: {
    phase: SessionKey,
    checks: SessionKey -> Set[int],
    refused: bool,
  }
  action init = state' = {
    phase: Live(NoPayload),
    checks: phases.mapBy(phase => Set()),
    refused: false,
  }
  // Pause, resume and end follow the session line's SessionNext edges.
  action move = {
    nondet dest = phases.oneOf()
    all {
      allows(sessionLine, state.phase, SessionNext, dest),
      state' = { ...state, phase: dest },
    }
  }
  // A check is recorded only where the session line allows its self-loop.
  action recordCheck = {
    nondet tag = Set(1, 2, 3, 4, 5).oneOf()
    val allowed = allows(sessionLine, state.phase, SessionCheck, state.phase)
    all {
      if (lineGate and not(allowed))
        state' = { ...state, refused: true }
      else
        state' = { ...state, checks: state.checks.set(state.phase,
          state.checks.get(state.phase).union(Set(tag))) }
    }
  }
  action step = any { move, recordCheck, state' = state }
  val Safety = state.checks.keys().forall(phase =>
    phase == Live(NoPayload) or phase == Paused(NoPayload) or state.checks.get(phase).size() == 0)
  val Success = state.checks.get(Live(NoPayload)).size() > 0 and
    state.checks.get(Paused(NoPayload)).size() > 0 and not(state.refused)
  val Fault = state.refused and state.checks.get(Ended(NoPayload)).size() == 0
}
module sessionCheck {
  import sessionCheckCase(lineGate = true).* from "./sessionCheck"
}
module sessionCheckMutant {
  import sessionCheckCase(lineGate = false).* from "./sessionCheck"
}
