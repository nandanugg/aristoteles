// A review command runs once and saves its outcome before the review append. A process
// that dies after the save leaves the capture in the journal; the restart reuses it, so
// the review entry happens exactly once and the outcome is not observed again.
// `reuseCapture` is the guard: without it the restart ignores the capture and the
// command runs and saves again, so the review observes the outcome a second time.
module commandCaptureCase {
  const reuseCapture: bool
  type Phase = ReadyToReview | Reviewing
  type Stage = Issued | Ran | Captured
  var state: {
    phase: Phase, rules: Set[int], stage: int -> Stage,
    captures: List[int], appends: List[int], crashed: bool, interrupted: bool
  }
  pure def count(items: List[int], rule: int): int =
    items.foldl(0, (n, entry) => if (entry == rule) n + 1 else n)
  // The restart restores a saved capture; an unsaved run is gone and runs again.
  pure def restored(stage: Stage): Stage =
    if (stage == Captured) (if (reuseCapture) Captured else Issued)
    else if (stage == Ran) Issued else stage
  action init = state' = { phase: ReadyToReview, rules: Set(1, 2), stage: Map(1 -> Issued, 2 -> Issued),
    captures: [], appends: [], crashed: false, interrupted: false }
  action execute = {
    nondet rule = state.rules.oneOf()
    all {
      state.phase == ReadyToReview, not(state.crashed), state.stage.get(rule) == Issued,
      state' = { ...state, stage: state.stage.set(rule, Ran) }
    }
  }
  action save = {
    nondet rule = state.rules.oneOf()
    all {
      state.phase == ReadyToReview, not(state.crashed), state.stage.get(rule) == Ran,
      state' = { ...state, stage: state.stage.set(rule, Captured), captures: state.captures.append(rule) }
    }
  }
  // The process dies after a run or a save; the restart keeps what the journal has.
  action crash = all {
    state.phase == ReadyToReview, not(state.crashed),
    state.rules.exists(rule => state.stage.get(rule) != Issued),
    state' = { ...state, crashed: true, interrupted: state.interrupted or
      state.rules.exists(rule => state.stage.get(rule) == Captured) }
  }
  action restart = all {
    state.phase == ReadyToReview, state.crashed,
    state' = { ...state, crashed: false,
      stage: state.stage.set(1, restored(state.stage.get(1))).set(2, restored(state.stage.get(2))) }
  }
  // The review reads a saved capture; one capture backs one entry.
  action appendReview = {
    nondet rule = state.rules.oneOf()
    all {
      state.phase == ReadyToReview, not(state.crashed), state.stage.get(rule) == Captured,
      count(state.appends, rule) < count(state.captures, rule),
      state' = { ...state, appends: state.appends.append(rule) }
    }
  }
  action startReview = all {
    state.phase == ReadyToReview, state.rules.forall(rule => count(state.appends, rule) == 1),
    state' = { ...state, phase: Reviewing } }
  action step = any { execute, save, crash, restart, appendReview, startReview, state' = state }
  // One saved outcome per command, one review entry per saved outcome, entries captured.
  val Safety = all {
    state.rules.forall(rule => count(state.captures, rule) <= 1),
    state.rules.forall(rule => count(state.appends, rule) <= 1),
    state.rules.forall(rule => count(state.appends, rule) <= count(state.captures, rule)) }
  // Both commands were captured and appended once, with no restart.
  val Success = state.phase == Reviewing and not(state.interrupted) and
    state.rules.forall(rule => count(state.appends, rule) == 1) and state.captures.length() == 2
  // A crash after a save: the capture survived the restart and the review still opened.
  val Fault = state.interrupted and state.phase == Reviewing and
    state.rules.forall(rule => count(state.appends, rule) == 1) and state.captures.length() == 2
}
module commandCapture {
  import commandCaptureCase(reuseCapture = true).* from "./commandCapture"
}
module commandCaptureMutant {
  import commandCaptureCase(reuseCapture = false).* from "./commandCapture"
}
