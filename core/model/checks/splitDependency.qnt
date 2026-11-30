// A split accepts a meaning-based partition at the current read.
//
// One parent has two parts. A partition names a distinct part per slot; a
// duplicated part is refused, and a partition written against an older read is
// refused as stale. The engine judges the meaning, not a stage spine: the guard
// `distinct` is the only partition rule, and the mutant deletes it so a
// duplicated part is accepted.
//
// Registered check (concurrency, corruption).
module splitDependencyCase {
  type Key = Left | Right
  type Partition = List[Key]

  const distinct: bool

  var state: {
    partition: Partition,
    read: int,
    refusedStale: bool,
    refusedDuplicate: bool,
  }

  action init = state' = { partition: [], read: 0, refusedStale: false, refusedDuplicate: false }

  pure def duplicated(ks: Partition): bool = ks[0] == ks[1]

  action split = {
    nondet basis = Set(0, 1).oneOf()
    nondet chosen = Set([Left, Right], [Left, Left]).oneOf()
    all {
      state.partition.length() == 0,
      state.read < 2,
      if (basis != state.read) state' = { ...state, refusedStale: true }
      else if (distinct and duplicated(chosen)) state' = { ...state, refusedDuplicate: true }
      else state' = { ...state, read: state.read + 1, partition: chosen }
    }
  }

  action step = any { split, state' = state }

  // An accepted partition gives every part its own place.
  val Safety = state.partition.length() == 0 or state.partition[0] != state.partition[1]
  val Success = state.partition == [Left, Right]
  val Fault = state.refusedStale and state.refusedDuplicate
}

module splitDependency {
  import splitDependencyCase(distinct = true).* from "./splitDependency"
}

module splitDependencyMutant {
  import splitDependencyCase(distinct = false).* from "./splitDependency"
}
