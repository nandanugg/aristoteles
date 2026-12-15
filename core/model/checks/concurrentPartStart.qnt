// Two Parallel sibling parts can concurrently start (`Task.next`) using the same shared
// read basis under the same accepted contract without the second failing as stale.
//
// Starting a Sent part advances the journal head and only that part's own `changedIn`,
// leaving its sibling's `changedIn` and the parent's `contractIn` unchanged.
// `perTaskRead` is the guard: admission checks `read >= changedIn(part)` and
// `read >= contractIn` instead of requiring `read == head`. Dropping it requires a
// global head match and falsely refuses the second sibling as stale.
module concurrentPartStartCase {
  const perTaskRead: bool
  type Part = First | Second
  type Phase = Sent | Working
  type Contract = V1 | V2
  type Pin = Unpinned | Pinned(Contract)
  type Refusal = TaskStale | ContractStale | FalseStale
  type State = {
    head: int, contract: Contract, contractIn: int,
    phase: Part -> Phase, changedIn: Part -> int,
    read: Part -> int, pinned: Part -> Pin, shared: bool, refused: Set[Refusal],
  }
  var state: State
  action init = state' = {
    head: 1, contract: V1, contractIn: 1,
    phase: Map(First -> Sent, Second -> Sent), changedIn: Map(First -> 1, Second -> 1),
    read: Map(First -> 0, Second -> 0), pinned: Map(First -> Unpinned, Second -> Unpinned),
    shared: false, refused: Set(),
  }
  pure def taskFresh(s: State, part: Part): bool =
    s.read.get(part) >= s.changedIn.get(part) and s.read.get(part) >= s.contractIn
  pure def readAdmits(s: State, part: Part): bool =
    if (perTaskRead) taskFresh(s, part) else s.read.get(part) == s.head
  action readBasis = {
    nondet part = Set(First, Second).oneOf()
    all {
      state.phase.get(part) == Sent, state.read.get(part) < state.contractIn,
      state' = { ...state, read: state.read.set(part, state.head) },
    }
  }
  action acceptContract = all {
    state.contract == V1, state.phase.get(First) == Sent or state.phase.get(Second) == Sent,
    state' = { ...state, head: state.head + 1, contract: V2, contractIn: state.head + 1 },
  }
  action start = {
    nondet part = Set(First, Second).oneOf()
    val r = state.read.get(part)
    all {
      r > 0, state.phase.get(part) == Sent or r < state.changedIn.get(part),
      if (state.phase.get(part) == Sent and readAdmits(state, part))
        state' = {
          ...state, head: state.head + 1, phase: state.phase.set(part, Working),
          changedIn: state.changedIn.set(part, state.head + 1),
          pinned: state.pinned.set(part, Pinned(state.contract)),
          shared: state.shared or r < state.head,
        }
      else
        val reason = if (state.phase.get(part) == Working) TaskStale
          else if (r < state.contractIn) ContractStale else FalseStale
        state' = { ...state, refused: state.refused.union(Set(reason)) }
    }
  }
  action step = any { readBasis, acceptContract, start, state' = state }
  pure def partValid(s: State, part: Part): bool =
    s.phase.get(part) == Working implies (s.pinned.get(part) != Unpinned and
      s.read.get(part) > 0 and s.read.get(part) < s.changedIn.get(part) and s.changedIn.get(part) <= s.head)
  val Safety = not(state.refused.contains(FalseStale)) and
    partValid(state, First) and partValid(state, Second) and
    (state.shared implies (state.phase.get(First) == Working and state.phase.get(Second) == Working and
      state.pinned.get(First) == state.pinned.get(Second)))
  val Success = state.phase.get(First) == Working and state.phase.get(Second) == Working and
    not(state.shared) and state.refused == Set()
  val Fault = state.phase.get(First) == Working and state.phase.get(Second) == Working and
    state.shared and Set(TaskStale, ContractStale).subseteq(state.refused)
}
module concurrentPartStart {
  import concurrentPartStartCase(perTaskRead = true).* from "./concurrentPartStart"
}
module concurrentPartStartMutant {
  import concurrentPartStartCase(perTaskRead = false).* from "./concurrentPartStart"
}
