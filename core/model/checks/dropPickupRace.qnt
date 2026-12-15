// Dropping a Sent task closes it immediately with no following moves, and a racing
// Task.next pickup at the pre-drop read position is refused.
//
// Sender and staff both read the task in Sent (at read 0). Whichever lands first advances
// `changedIn` and the phase: drop closes straight to Dropped (`[Close]`) and refuses a
// racing pickup (`Stale` at read 0, `WrongMove` at read 1); pickup enters Working
// (`[Pickup]`) and refuses a racing pre-pickup drop (`Stale`). `checksReadAndPhase` is the
// guard (`changedIn <= read` and `phase == Sent`); dropping it admits pickup onto Dropped.
module dropPickupRaceCase {
  const checksReadAndPhase: bool
  type Task = Sent | Working | Dropped
  type Event = Pickup | Close
  type Read = PreRace | Current
  type Observation = PickupStale | PickupWrongMove | DropStale
  var state: {
    task: Task, changedIn: int, journal: List[Event], saw: Set[Observation], racedPickup: bool
  }

  action init = state' = {
    task: Sent, changedIn: 0, journal: [], saw: Set(), racedPickup: false
  }
  action pickup = {
    nondet basis = Set(PreRace, Current).oneOf()
    val read = if (basis == PreRace) 0 else state.changedIn
    all {
      state.task == Sent or state.task == Dropped,
      state' = if (state.task == Sent and state.changedIn <= read)
          { ...state, task: Working, changedIn: state.changedIn + 1,
            journal: state.journal.append(Pickup) }
        else if (checksReadAndPhase)
          { ...state, saw: state.saw.union(Set(
              if (state.changedIn > read) PickupStale else PickupWrongMove)) }
        else
          { ...state, task: Working, changedIn: state.changedIn + 1,
            journal: state.journal.append(Pickup), racedPickup: true }
    }
  }
  action drop = all {
    state.task == Sent or state.task == Working,
    state' = if (state.task == Sent and state.changedIn <= 0)
        { ...state, task: Dropped, changedIn: state.changedIn + 1,
          journal: state.journal.append(Close) }
      else { ...state, saw: state.saw.union(Set(DropStale)) }
  }
  action step = any { pickup, drop, state' = state }

  val Safety = all {
    not(state.racedPickup),
    state.journal.length() <= 1,
    match state.task {
    | Sent => state.journal == [] and state.changedIn == 0
    | Working => state.journal == [Pickup] and state.changedIn == 1
    | Dropped => state.journal == [Close] and state.changedIn == 1
    },
    state.saw.contains(PickupStale) implies state.task == Dropped,
    state.saw.contains(PickupWrongMove) implies state.task == Dropped,
    state.saw.contains(DropStale) implies state.task == Working,
  }
  val Success = state.task == Working and state.journal == [Pickup] and
    state.saw.contains(DropStale)
  val Fault = state.task == Dropped and state.journal == [Close] and
    Set(PickupStale, PickupWrongMove).subseteq(state.saw)
}
module dropPickupRace { import dropPickupRaceCase(checksReadAndPhase = true).* from "./dropPickupRace" }
module dropPickupRaceMutant { import dropPickupRaceCase(checksReadAndPhase = false).* from "./dropPickupRace" }
