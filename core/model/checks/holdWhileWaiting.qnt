// A holder of a subagent slot, a group assignment or a command-run guard that must wait on a
// resource another holder may need releases its own hold first, so two holders never wait on
// each other (B30). `releaseBeforeWait` is the guard: without it a holder keeps its hold while
// it waits, and neither holder can be served.
// Size: 125 lines. The case carries a real holder wait (a waiter must hold something), the
// release, and a crash witness; it runs past the "about 80" note. Nanda's size ruling is
// pending (D5); the names are model-local, not ruled domain names.
module holdWhileWaitingCase {
  const releaseBeforeWait: bool
  type Holder = First | Second
  type Resource = Slot | Group | Guard
  type Holding = Holds(Resource) | Empty
  type Status = Idle | Waiting
  pure val holders = Set(First, Second)
  var state: {
    holds: Holder -> Holding,
    needs: Holder -> Resource,
    status: Holder -> Status,
    acquired: Set[Holder],
    waited: Set[Holder],
    crashed: Set[Holder],
  }
  pure def holding(holds: Holder -> Holding, resource: Resource): bool =
    holders.exists(holder => holds.get(holder) == Holds(resource))
  pure def free(holds: Holder -> Holding): Set[Resource] =
    Set(Slot, Group, Guard).exclude(Set(Slot, Group, Guard).filter(resource => holding(holds, resource)))
  action init = state' = {
    holds: Map(First -> Empty, Second -> Empty),
    needs: Map(First -> Slot, Second -> Slot),
    status: Map(First -> Idle, Second -> Idle),
    acquired: Set(), waited: Set(), crashed: Set(),
  }
  // A holder takes one free resource.
  action acquire = {
    nondet holder = holders.oneOf()
    nondet resource = free(state.holds).oneOf()
    all {
      state.status.get(holder) == Idle,
      state.holds.get(holder) == Empty,
      not(holding(state.holds, resource)),
      state' = { ...state, holds: state.holds.set(holder, Holds(resource)) }
    }
  }

  // A holder that still holds a resource and must wait for one another holder has releases its
  // own hold before it waits (the guard), or keeps it and waits (the mutant).
  action wait = {
    nondet holder = holders.oneOf()
    nondet resource = Set(Slot, Group, Guard).oneOf()
    all {
      state.status.get(holder) == Idle,
      state.holds.get(holder) != Empty,
      state.holds.get(holder) != Holds(resource),
      holding(state.holds, resource),
      state' = if (releaseBeforeWait)
        { ...state, holds: state.holds.set(holder, Empty), status: state.status.set(holder, Waiting),
          needs: state.needs.set(holder, resource), waited: state.waited.union(Set(holder)) }
      else
        { ...state, status: state.status.set(holder, Waiting),
          needs: state.needs.set(holder, resource), waited: state.waited.union(Set(holder)) }
    }
  }

  // A waiter is served once nothing holds its need; it then holds that resource.
  action serve = {
    nondet holder = holders.oneOf()
    val need = state.needs.get(holder)
    all {
      state.status.get(holder) == Waiting,
      not(holding(state.holds, need)),
      state' = { ...state, holds: state.holds.set(holder, Holds(need)),
        status: state.status.set(holder, Idle), acquired: state.acquired.union(Set(holder)) }
    }
  }
  // A holder that is done releases its resource.
  action done = {
    nondet holder = holders.oneOf()
    all {
      state.status.get(holder) == Idle,
      match state.holds.get(holder) {
        | Holds(_) => true
        | Empty => false
      },
      state' = { ...state, holds: state.holds.set(holder, Empty) }
    }
  }

  // A holder dies; the kernel releases its guard and the engine its slot, so a waiter is served.
  action crash = {
    nondet holder = holders.oneOf()
    all {
      match state.holds.get(holder) {
        | Holds(_) => true
        | Empty => false
      },
      state.status.get(holder) == Idle,
      state' = { ...state, holds: state.holds.set(holder, Empty),
        crashed: state.crashed.union(Set(holder)) }
    }
  }
  action step = any { acquire, wait, serve, done, crash, state' = state }

  // No holder waits while it still holds a resource: a waiter's slot is Empty.
  val Safety = holders.forall(holder =>
    not(state.status.get(holder) == Waiting) or state.holds.get(holder) == Empty)

  // Both holders waited for what the other held, and both were served while empty.
  val Success = all {
    state.acquired == holders,
    state.waited == holders,
    Safety,
  }

  // The second holder died while holding Group; First had released Slot to wait for Group, and
  // the released hold let the waiter take Group.
  val Fault = all {
    state.crashed.contains(Second),
    state.acquired.contains(First),
    state.waited.contains(First),
    state.holds.get(First) == Holds(Group),
    Safety,
  }
}
module holdWhileWaiting { import holdWhileWaitingCase(releaseBeforeWait = true).* from "./holdWhileWaiting" }
module holdWhileWaitingMutant { import holdWhileWaitingCase(releaseBeforeWait = false).* from "./holdWhileWaiting" }
