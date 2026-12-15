// A relayed owner act applies at once: the host relays the owner's words and the recorded
// move is the only move applied, once. The act line has no ask, decline or risk phase.
//
// Faults modelled: duplicate relay (same key), a stale captured basis, a relayed move from
// another actor, an infeasible move, and an out-of-order pair (the move changes before the
// relay, which is refused). `moveGuard` is this check's one guard: without it a relay
// applies a move other than the recorded one, and Safety fails.
module relayedActCase {
  type Move = TakeAsIs | Drop | Split
  type Status = Idle | Applied({ move: Move })
  const moveGuard: bool
  var state: {
    status: Status,
    available: bool,       // the move's own guard currently allows it
    moveBasis: int,        // changes when the move changes before the relay
    applied: int,          // direct relay applications
    duplicate: bool,       // a duplicate relay was refused
    stale: bool,           // a stale relay was refused
    forged: bool,          // a non-host relay was refused
    outOfOrder: bool,      // a move change intervened before the relay
    refused: bool,         // an infeasible relay was refused
    wrong: bool            // the applied move differs from the recorded one
  }

  action init = {
    nondet available = Set(false, true).oneOf()
    state' = {
      status: Idle, available: available, moveBasis: 0, applied: 0,
      duplicate: false, stale: false, forged: false, outOfOrder: false,
      refused: false, wrong: false
    }
  }

  pure def isApplied(s: Status): bool = match s {
    | Applied(_) => true
    | Idle => false
  }

  pure def appliedMove(s: Status): Move = match s {
    | Applied(a) => a.move
    | Idle => TakeAsIs
  }

  pure def relay(s: Status, recorded: Move, available: bool): Status =
    if (not(available)) s
    else Applied({ move: if (moveGuard) recorded else TakeAsIs })

  action applyMove = {
    nondet recorded = Set(TakeAsIs, Drop, Split).oneOf()
    val after = relay(state.status, recorded, state.available)
    all {
      state.status == Idle,
      state' = { ...state, status: after,
        applied: if (isApplied(after)) state.applied + 1 else state.applied,
        wrong: state.wrong or (isApplied(after) and appliedMove(after) != recorded),
        refused: state.refused or not(state.available)
      }
    }
  }

  // The move changes between the host's read and its relay.
  action moveChanges = all {
    state.status == Idle, state.moveBasis < 1,
    state' = { ...state, moveBasis: state.moveBasis + 1 }
  }

  // The relay arrives after the move changed; it is refused as stale.
  action lateRelay = all {
    state.status == Idle, state.moveBasis > 0,
    state' = { ...state, stale: true, outOfOrder: true }
  }

  // Another actor relays; the act line refuses it.
  action forgedRelay = all {
    state.status == Idle,
    state' = { ...state, forged: true }
  }

  // The same relay key arrives twice; the second is refused.
  action duplicateRelay = all {
    state.status != Idle,
    state' = { ...state, duplicate: true }
  }

  // A finished act leaves room for the next relayed act.
  action reset = {
    nondet available = Set(false, true).oneOf()
    all {
      state.status != Idle,
      state' = { ...state, status: Idle, available: available, moveBasis: 0 }
    }
  }

  action step = any {
    applyMove, moveChanges, lateRelay, forgedRelay, duplicateRelay, reset, state' = state
  }

  // A relay applies exactly the recorded act once; a duplicate is refused, and no forbidden
  // relay is ever applied.
  val Safety =
    not(state.wrong) and
    (state.status != Idle implies state.applied >= 1)

  // A direct relay applied its recorded move.
  val Success = state.applied >= 1 and not(state.wrong)

  // Every bad attempt was refused while a correct relay still applied.
  val Fault =
    state.duplicate and state.stale and state.forged and state.outOfOrder and
    state.refused and state.applied >= 1 and not(state.wrong)
}

module relayedAct {
  import relayedActCase(moveGuard = true).* from "./relayedAct"
}

module relayedActMutant {
  import relayedActCase(moveGuard = false).* from "./relayedAct"
}
