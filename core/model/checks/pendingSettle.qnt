// A settlement never deletes a row whose source's accept is in flight.
//
// A reserves a Pending row, commits its journal and marks the row Committed while holding its
// commit lock throughout. B settles a Pending row only with that lock free; `settleNeedsLock`
// is the guard. The mutant settles without the lock and deletes the row before A's journal
// commit lands, so the row is gone after the source accepted it.
module pendingSettleCase {
  const settleNeedsLock: bool

  type Phase = Idle | Working | Finished | Crashed
  type Journal = Empty | Accepted
  type Row = None | Pending | Committed | Deleted

  var state: { phase: Phase, journal: Journal, row: Row, lock: bool }

  action init = state' = { phase: Idle, journal: Empty, row: None, lock: false }
  action reserve = all {
    state.phase == Idle,
    state' = { phase: Working, journal: Empty, row: Pending, lock: true },
  }
  action commit = all {
    state.phase == Working, state.lock, state.journal == Empty,
    state' = { ...state, journal: Accepted },
  }
  action mark = all {
    state.phase == Working, state.lock, state.journal == Accepted, state.row == Pending,
    state' = { ...state, phase: Finished, row: Committed, lock: false },
  }
  action crash = all {
    state.phase == Working, state.lock,
    state' = { ...state, phase: Crashed, lock: false },
  }
  action settle = all {
    state.row == Pending,
    settleNeedsLock implies not(state.lock),
    if (state.journal == Accepted) state' = { ...state, row: Committed }
    else state' = { ...state, row: Deleted },
  }
  action step = any { reserve, commit, mark, crash, settle, state' = state }

  val Safety = state.row == Deleted implies (not(state.lock) and state.journal == Empty)
  val Success = state.row == Committed and state.journal == Accepted
  val Fault = state.row == Deleted and state.phase == Crashed and not(state.lock)
}
module pendingSettle { import pendingSettleCase(settleNeedsLock = true).* from "./pendingSettle" }
module pendingSettleMutant { import pendingSettleCase(settleNeedsLock = false).* from "./pendingSettle" }
