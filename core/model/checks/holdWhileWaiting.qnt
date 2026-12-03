// A holder of a subagent slot, group assignment or command-run guard releases its hold before
// it waits, so two holders never wait on each other; a crash releases the dead holder's hold
// so a waiter is served. `releaseBeforeWait` is the release guard, `crashReleases` the crash one.
module holdWhileWaitingCase {
  const releaseBeforeWait: bool
  const crashReleases: bool
  type Holder = First | Second
  type Resource = Slot | Group | Guard
  type Holding = Holds(Resource) | Empty
  type Status = Idle | Waiting
  pure val holders = Set(First, Second)
  var state: {
    holds: Holder -> Holding, needs: Holder -> Resource, status: Holder -> Status,
    acquired: Set[Holder], waited: Set[Holder], crashed: Set[Holder], released: Set[Resource],
  }
  pure def holding(holds: Holder -> Holding, resource: Resource): bool =
    holders.exists(holder => holds.get(holder) == Holds(resource))
  pure def free(holds: Holder -> Holding): Set[Resource] =
    Set(Slot, Group, Guard).exclude(Set(Slot, Group, Guard).filter(resource => holding(holds, resource)))
  pure def heldResource(held: Holding): Resource = match held { | Holds(resource) => resource | Empty => Slot }
  action init = state' = {
    holds: Map(First -> Empty, Second -> Empty), needs: Map(First -> Slot, Second -> Slot),
    status: Map(First -> Idle, Second -> Idle), acquired: Set(), waited: Set(), crashed: Set(), released: Set(),
  }
  action acquire = {
    nondet holder = holders.oneOf()
    nondet resource = free(state.holds).oneOf()
    all {
      state.status.get(holder) == Idle, state.holds.get(holder) == Empty, not(holding(state.holds, resource)),
      not(state.crashed.contains(holder)),
      state' = { ...state, holds: state.holds.set(holder, Holds(resource)) }
    }
  }
  action wait = {
    nondet holder = holders.oneOf()
    nondet resource = Set(Slot, Group, Guard).oneOf()
    all {
      state.status.get(holder) == Idle, state.holds.get(holder) != Empty,
      state.holds.get(holder) != Holds(resource), holding(state.holds, resource),
      state' = if (releaseBeforeWait)
        { ...state, holds: state.holds.set(holder, Empty), status: state.status.set(holder, Waiting), needs: state.needs.set(holder, resource), waited: state.waited.union(Set(holder)) }
      else
        { ...state, status: state.status.set(holder, Waiting), needs: state.needs.set(holder, resource), waited: state.waited.union(Set(holder)) }
    }
  }
  action serve = {
    nondet holder = holders.oneOf()
    all {
      state.status.get(holder) == Waiting, not(holding(state.holds, state.needs.get(holder))),
      state' = { ...state, holds: state.holds.set(holder, Holds(state.needs.get(holder))), status: state.status.set(holder, Idle), acquired: state.acquired.union(Set(holder)) }
    }
  }
  action done = {
    nondet holder = holders.oneOf()
    all {
      state.status.get(holder) == Idle, state.holds.get(holder) != Empty,
      state' = { ...state, holds: state.holds.set(holder, Empty) }
    }
  }
  action crash = {
    nondet holder = holders.oneOf()
    val held = state.holds.get(holder)
    all {
      held != Empty, state.status.get(holder) == Idle,
      state' = { ...state, crashed: state.crashed.union(Set(holder)),
        released: if (crashReleases) state.released.union(Set(heldResource(held))) else state.released,
        holds: if (crashReleases) state.holds.set(holder, Empty) else state.holds }
    }
  }
  action step = any { acquire, wait, serve, done, crash, state' = state }
  val Safety = holders.forall(holder =>
    (not(state.status.get(holder) == Waiting) or state.holds.get(holder) == Empty) and
      (not(state.crashed.contains(holder)) or state.holds.get(holder) == Empty))
  val Success = all { state.acquired == holders, state.waited == holders, Safety }
  // Second crashed while holding Group, the resource First waited for; the crash released it.
  val Fault = all {
    state.released.contains(Group), state.crashed.contains(Second), state.needs.get(First) == Group,
    state.waited.contains(First), state.acquired.contains(First), state.holds.get(First) == Holds(Group), Safety }
}
module holdWhileWaiting { import holdWhileWaitingCase(releaseBeforeWait = true, crashReleases = true).* from "./holdWhileWaiting" }
module holdWhileWaitingMutant { import holdWhileWaitingCase(releaseBeforeWait = false, crashReleases = true).* from "./holdWhileWaiting" }
