// A relayed owner act applies once: the host records the key and move, and the act applies
// that move to that key. A forged, duplicate, stale, late or infeasible relay is refused
// and leaves the applied domain unchanged. `moveGuard` is the one guard this check's mutant
// removes: without it the relay records one move and applies another, so Safety fails.
module relayedActCase {
  type Move = TakeAsIs | Drop | Split
  type Key = K1 | K2
  type Act = { key: Key, move: Move }
  const moveGuard: bool
  type Domain = { recorded: Key -> Move, applied: List[Act], changed: bool }
  var state: {
    domain: Domain, forged: bool, duplicate: bool, stale: bool, refused: bool,
  }
  pure def keysOf(acts: List[Act]): Set[Key] =
    acts.foldl(Set(), (seen, act) => seen.union(Set(act.key)))
  pure def matched(domain: Domain): bool =
    domain.applied.indices().forall(i => domain.applied.indices().forall(j =>
      i == j or domain.applied[i].key != domain.applied[j].key)) and
    domain.recorded.keys() == keysOf(domain.applied) and
    domain.applied.indices().forall(i => domain.recorded.get(domain.applied[i].key) == domain.applied[i].move)
  action init = state' = {
    domain: { recorded: Map(), applied: [], changed: false },
    forged: false, duplicate: false, stale: false, refused: false,
  }
  // The host records the key and move, then applies the guarded move to that key once.
  action applyMove = {
    nondet key = Set(K1, K2).oneOf()
    nondet recorded = Set(TakeAsIs, Drop, Split).oneOf()
    val move = if (moveGuard) recorded else TakeAsIs
    all {
      not(keysOf(state.domain.applied).contains(key)),
      not(state.domain.recorded.keys().contains(key)),
      state' = { ...state, domain: { ...state.domain,
        recorded: state.domain.recorded.put(key, recorded),
        applied: state.domain.applied.append({ key: key, move: move }) } }
    }
  }
  // An infeasible relay is refused and leaves the applied domain unchanged.
  action infeasibleRelay = all {
    not(state.refused), state' = { ...state, refused: true }
  }
  // The move basis changes before the host's late relay; the late relay is stale, refused,
  // and leaves the applied domain unchanged.
  action moveChanges = all {
    not(state.domain.changed), state' = { ...state, domain: { ...state.domain, changed: true } }
  }
  action lateRelay = all {
    state.domain.changed, not(state.stale), state' = { ...state, stale: true }
  }
  // Another actor relays; it is refused and leaves the applied domain unchanged.
  action forgedRelay = all {
    not(state.forged), state' = { ...state, forged: true }
  }
  // The same key arrives twice; it is refused and leaves the applied domain unchanged.
  action duplicateRelay = {
    nondet key = Set(K1, K2).oneOf()
    all {
      keysOf(state.domain.applied).contains(key), not(state.duplicate),
      state' = { ...state, duplicate: true }
    }
  }
  action step = any { applyMove, infeasibleRelay, moveChanges, lateRelay, forgedRelay,
    duplicateRelay, state' = state }

  // Every applied act equals its recorded move at its key once; refused attempts never add
  // or alter the recorded or applied domain.
  val Safety = matched(state.domain)
  val Applied = state.domain.applied.length() >= 1 and matched(state.domain)
  // The host applied a recorded move and made no fault attempt.
  val Success = Applied and not(state.forged) and not(state.duplicate) and
    not(state.stale) and not(state.refused)
  // Every fault class was refused while a recorded relay still applied.
  val Fault = Applied and state.forged and state.duplicate and state.stale and state.refused
}
module relayedAct {
  import relayedActCase(moveGuard = true).* from "./relayedAct"
}
module relayedActMutant {
  import relayedActCase(moveGuard = false).* from "./relayedAct"
}
