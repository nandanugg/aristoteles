// A read sees a shared guidance version only after the project synced to it.
//
// `syncFirst` is the guard. The mutant reads the local version after the store moved on and
// serves stale guidance; the synced path reads the store's latest.
module guidanceSyncCase {
  const syncFirst: bool
  var state: { store: int, local: int, read: int, synced: bool, refused: bool }

  action init = state' = { store: 1, local: 1, read: 1, synced: false, refused: false }
  action publish = all { state.store == 1, state' = { ...state, store: 2 } }
  action sync = all {
    state.store == 2, state.local == 1,
    state' = { ...state, local: 2, read: state.store, synced: true }
  }
  action serve = all {
    if (syncFirst) state.synced else true,
    if (state.synced) state' = { ...state, read: state.store }
    else { state' = { ...state, synced: true, read: state.local } }
  }
  action staleRead = all {
    state.store == 2, state.local == 1, not(state.synced),
    if (syncFirst) { state' = { ...state, refused: true } }
    else { state' = { ...state, synced: true, read: state.local } }
  }
  action step = any { publish, sync, serve, staleRead, state' = state }

  val Safety = state.synced implies state.read == state.store
  val Success = state.synced and state.read == 2
  val Fault = state.refused and not(state.synced)
}
module guidanceSync {
  import guidanceSyncCase(syncFirst = true).* from "./guidanceSync"
}
module guidanceSyncMutant {
  import guidanceSyncCase(syncFirst = false).* from "./guidanceSync"
}
