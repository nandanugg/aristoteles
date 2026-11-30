// A review command's durable issuance precedes its effect. A process that dies after the
// record and before the run leaves a record with no effect, and the restart runs the
// recorded command. A process that dies before the record leaves no record and no effect.
// An effect never appears without its record. `recordBeforeRun` is the guard: the run
// step reads a durable record. Without it the command runs first and its effect lands
// while the journal holds no record of it.
module commandOrderingCase {
  const recordBeforeRun: bool
  type Phase = ReadyToReview | Reviewing
  type Stage = Fresh | Recorded | Ran
  var state: {
    phase: Phase, rules: Set[int], stage: int -> Stage,
    records: List[int], effects: List[int],
    crashed: bool, interrupted: bool
  }
  pure def count(items: List[int], rule: int): int =
    items.foldl(0, (n, entry) => if (entry == rule) n + 1 else n)
  action init = state' = {
    phase: ReadyToReview, rules: Set(1, 2), stage: Map(1 -> Fresh, 2 -> Fresh),
    records: [], effects: [], crashed: false, interrupted: false }
  // The receipt row is written before any run.
  action record = {
    nondet rule = state.rules.oneOf()
    all {
      state.phase == ReadyToReview, not(state.crashed), state.stage.get(rule) == Fresh,
      state' = { ...state, stage: state.stage.set(rule, Recorded),
        records: state.records.append(rule) }
    }
  }
  // The run writes its effect. The guard makes it read the record first; the mutant may
  // run a fresh receipt straight away.
  action execute = {
    nondet rule = state.rules.oneOf()
    all {
      state.phase == ReadyToReview, not(state.crashed),
      state.stage.get(rule) == Recorded or not(recordBeforeRun),
      state.stage.get(rule) != Ran,
      state' = { ...state, stage: state.stage.set(rule, Ran),
        effects: state.effects.append(rule) }
    }
  }
  // The process dies. A record whose run never happened is still there for the restart.
  action crash = all {
    state.phase == ReadyToReview, not(state.crashed),
    state.rules.exists(rule => state.stage.get(rule) != Fresh),
    state' = { ...state, crashed: true,
      interrupted: state.interrupted or
        state.rules.exists(rule => state.stage.get(rule) == Recorded) }
  }
  action restart = all {
    state.phase == ReadyToReview, state.crashed,
    state' = { ...state, crashed: false }
  }
  action startReview = all {
    state.phase == ReadyToReview,
    state.rules.forall(rule => state.stage.get(rule) == Ran),
    state' = { ...state, phase: Reviewing }
  }
  action step = any { record, execute, crash, restart, startReview, state' = state }
  // Every effect has exactly one durable record; a receipt runs at most once.
  val Safety = all {
    state.effects.indices().forall(i => count(state.records, state.effects[i]) == 1),
    state.rules.forall(rule => count(state.effects, rule) <= 1),
  }
  // Both receipts were recorded, then both ran, with no crash.
  val Success = state.phase == Reviewing and not(state.interrupted) and
    state.records.length() == 2 and state.effects.length() == 2
  // A crash left a record with no effect; the restart ran the recorded command and the
  // review still opened.
  val Fault = state.interrupted and state.phase == Reviewing and
    state.records.length() == 2 and state.effects.length() == 2
}
module commandOrdering {
  import commandOrderingCase(recordBeforeRun = true).* from "./commandOrdering"
}
module commandOrderingMutant {
  import commandOrderingCase(recordBeforeRun = false).* from "./commandOrdering"
}
