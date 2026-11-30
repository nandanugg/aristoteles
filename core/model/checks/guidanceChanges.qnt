// A delayed report on an older checked basis is refused.
//
// A Done artifact was proved against `V1` ([R1, S1]). Accepting `V2` changes R1 to R2
// and keeps S1, so the engine computes the recheck once: checked = [R2], dropped = [R1],
// unchanged = [S1]. A newer acceptance (`V3`) supersedes that basis while the old review
// child is still running. `exactBasis` is the guard that a report belongs to the exact
// basis now dispatched: without it the old child's report lands on the newer acceptance
// and closes Done with the superseded outcomes.
//
// The exact shape of the dispatched list is its own claim in `guidanceList`. This check
// keeps `exactList` at its faithful value so its one mutant certifies only `exactBasis`.
//
// Note (no edit here): the implementation replaces the open basis in the acceptance append
// (`recheckFollowing` in core/state/required-following.ts, the same append that stops the
// superseded child), so it never reaches the separate `replace` action this model takes
// after `supersede` and `reportOld`. The model stays a safe superset — its Safety allows the
// old basis only in the superseded state and its replay treats `replace` as already done —
// and the two actions can be folded into one in a later guidance-model pass, at the
// granularity `recheckSupersede` now uses.
module guidanceChangesCase {
  const exactBasis: bool
  const exactList: bool
  type Version = V2 | V3
  type Criterion = R1 | R2 | R3 | S1
  type Basis = Old | Recheck({ version: Version, toCheck: List[Criterion] })
  type Phase = ReadyToReview | Reviewing | Done
  var state: {
    phase: Phase,
    accepted: Version,
    basis: Basis,
    outcomes: List[Criterion],
    superseded: bool,
    refused: bool,
  }

  // The criteria the Done artifact proved before the first acceptance.
  pure val proved = [R1, S1]
  pure def inList(criterion: Criterion, list: List[Criterion]): bool =
    list.foldl(false, (found, entry) => found or entry == criterion)
  pure def current(version: Version): List[Criterion] = match version {
    | V2 => [R2, S1]
    | V3 => [R3, S1]
  }
  // R2 is new and S1 is unchanged for V2; R3 is new and S1 is unchanged for V3.
  pure def changed(version: Version): List[Criterion] =
    current(version).foldl([], (toCheck, criterion) =>
      if (inList(criterion, proved)) toCheck else toCheck.append(criterion))
  // The engine's dispatched list; the mutant dispatches every current criterion, so it
  // checks S1 again even though the Done outcomes already prove it.
  pure def listed(version: Version): List[Criterion] =
    if (exactList) changed(version) else current(version)

  action init = {
    state' = { phase: ReadyToReview, accepted: V2, basis: Recheck({ version: V2, toCheck: changed(V2) }), outcomes: [S1],
      superseded: false, refused: false }
  }
  action startReview = all {
    state.phase == ReadyToReview, state.basis == Recheck({ version: state.accepted, toCheck: changed(state.accepted) }),
    state' = { ...state, phase: Reviewing }
  }
  // The fresh child reports exactly the listed criteria.
  action report = all {
    state.phase == Reviewing, state.basis == Recheck({ version: state.accepted, toCheck: changed(state.accepted) }),
    state' = { ...state, phase: Done, outcomes: current(state.accepted) }
  }
  // A newer revision is accepted while the old basis is still in review.
  action supersede = all {
    state.phase == Reviewing, state.accepted == V2, state.basis == Recheck({ version: V2, toCheck: changed(V2) }),
    state' = { ...state, accepted: V3, superseded: true }
  }
  // The delayed report arrives on the old basis.
  action reportOld = all {
    state.phase == Reviewing, state.basis == Recheck({ version: V2, toCheck: changed(V2) }), state.accepted == V3,
    if (exactBasis) state' = { ...state, refused: true }
    else state' = { ...state, phase: Done, outcomes: current(V2) }
  }
  // The old child is disposed and the engine replaces the basis explicitly.
  action replace = all {
    state.phase == Reviewing, state.accepted == V3, state.basis == Recheck({ version: V2, toCheck: changed(V2) }), state.refused,
    state' = { ...state, phase: ReadyToReview, basis: Recheck({ version: V3, toCheck: listed(V3) }), outcomes: [S1] }
  }
  action step = any { startReview, report, supersede, reportOld, replace, state' = state }

  val Safety = all {
    // No stale outcome survives: the Done outcomes are exactly the current criteria.
    (state.phase == Done) implies state.outcomes == current(state.accepted),
    // The dispatched check list names exactly the changed or new criteria; an unchanged
    // criterion is never checked again.
    match state.basis {
    | Old => true
    | Recheck(basis) => basis.toCheck == changed(basis.version)
    },
    match state.phase {
    | ReadyToReview => state.basis == Recheck({ version: state.accepted, toCheck: changed(state.accepted) })
    | Reviewing => state.basis == Recheck({ version: state.accepted, toCheck: changed(state.accepted) }) or
        (state.superseded and state.accepted == V3 and state.basis == Recheck({ version: V2, toCheck: changed(V2) }))
    | Done => true
    },
  }
  // The ordinary recheck returns Done on its own basis.
  val Success = state.phase == Done and state.accepted == V2 and state.outcomes == [R2, S1]
  // The superseding edit refuses the old report and keeps the old basis in review.
  val Fault = state.superseded and state.refused and state.phase == Reviewing and
    state.basis == Recheck({ version: V2, toCheck: changed(V2) })
  // After the explicit replacement the newest criteria reach Done.
  val ReplacedDone = state.phase == Done and state.accepted == V3 and state.outcomes == [R3, S1]
}
module guidanceChanges {
  import guidanceChangesCase(exactBasis = true, exactList = true).* from "./guidanceChanges"
}
module guidanceChangesMutant {
  import guidanceChangesCase(exactBasis = false, exactList = true).* from "./guidanceChanges"
}
