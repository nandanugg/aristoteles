// U15 model: a relayed human act assessed by the host in its own session.
//
// One move is live at a time. A reversible move applies at relay time.
// A wide move is asked to the owner and applies only on the owner's yes.
// The host's judgment on an unlisted move is modelled by picking either
// risk class for the judged move.
//
// Faults modelled: duplicate relay (same key), stale captured basis, forged
// owner acceptance, an infeasible move, and an out-of-order pair (the first
// act changes the move; the second is refused, then the stale yes is refused).
// Safety also requires the applied move to equal the asked move.
//
// `moveGuard` is this check's one guard: without it the owner's yes applies a
// move other than the one asked. The ask-only claim (a wide act is never applied
// without an ask) is `relayedAsk`; this check keeps `askGuard` at its faithful
// value so its one mutant certifies only move equality.

module relayedActCase {
  type Move = TakeAsIs | EndProject | Judged
  type Risk = Reversible | Wide
  type Status =
    | Idle
    | Asked({ risk: Risk, move: Move, basis: int })
    | Applied({ risk: Risk, move: Move })
    | Declined

  // The first mutant flips askGuard to false.
  const askGuard: bool
  // This check's mutant flips moveGuard to false (apply a different move).
  const moveGuard: bool

  var state: {
    status: Status,
    available: bool,       // the move's own guard currently allows it
    moveBasis: int,        // changes when the move changes before the yes
    wideAskedMove: Move,   // the move named in the live wide ask
    lastWideAskedMove: Move,   // the asked move of the last wide application
    lastWideAppliedMove: Move, // the move actually applied last
    direct: int,           // reversible applications
    confirmed: int,        // wide applications after an owner yes
    asks: int,             // wide asks addressed to the owner
    outOfOrder: bool,      // a move change intervened before the yes
    refused: bool,         // an infeasible relay was refused
    duplicate: bool,       // a duplicate relay was refused
    stale: bool,           // a stale yes was refused
    forged: bool,          // a non-owner yes was refused
    wrong: bool            // a move applied without its required authority
  }

  action init = {
    nondet available = Set(false, true).oneOf()
    state' = {
      status: Idle, available: available, moveBasis: 0,
      wideAskedMove: TakeAsIs, lastWideAskedMove: TakeAsIs, lastWideAppliedMove: TakeAsIs,
      direct: 0, confirmed: 0, asks: 0,
      outOfOrder: false, refused: false, duplicate: false, stale: false, forged: false, wrong: false
    }
  }

  pure def inc(n: int, cap: int): int = if (n < cap) n + 1 else n

  pure def isAsked(s: Status): bool = match s {
    | Asked(a) => true
    | _ => false
  }

  pure def isApplied(s: Status): bool = match s {
    | Applied(a) => true
    | _ => false
  }

  pure def isFinished(s: Status): bool = match s {
    | Applied(a) => true
    | Declined => true
    | _ => false
  }

  pure def riskOf(s: Status): Risk = match s {
    | Asked(a) => a.risk
    | Applied(a) => a.risk
    | _ => Reversible
  }

  pure def moveOf(s: Status): Move = match s {
    | Asked(a) => a.move
    | Applied(a) => a.move
    | _ => TakeAsIs
  }

  pure def acceptAsked(s: Status, actor: int, currentBasis: int): Status = match s {
    | Asked(a) =>
        if (actor == 0 and a.basis == currentBasis)
          Applied({ risk: a.risk, move: if (moveGuard) a.move else TakeAsIs })
        else s
    | _ => s
  }

  // A reversible act: the host applies the move at once.
  action relayReversible = {
    val after = if (state.available) Applied({ risk: Reversible, move: TakeAsIs }) else state.status
    all {
      state.status == Idle,
      state' = { ...state, status: after,
        direct: if (isApplied(after)) inc(state.direct, 1) else state.direct,
        refused: state.refused or (not(state.available))
      }
    }
  }

  // A ruled always-ask act: end the project.
  action relayWide = {
    val after = if (not(state.available)) state.status
      else if (askGuard) Asked({ risk: Wide, move: EndProject, basis: state.moveBasis })
      else Applied({ risk: Wide, move: EndProject })
    all {
      state.status == Idle,
      state' = { ...state, status: after,
        asks: if (isAsked(after)) inc(state.asks, 1) else state.asks,
        confirmed: if (isApplied(after)) inc(state.confirmed, 1) else state.confirmed,
        wideAskedMove: if (isAsked(after)) EndProject else state.wideAskedMove,
        lastWideAskedMove: if (isApplied(after)) state.wideAskedMove else state.lastWideAskedMove,
        lastWideAppliedMove: if (isApplied(after)) EndProject else state.lastWideAppliedMove,
        wrong: state.wrong or isApplied(after),
        refused: state.refused or (not(state.available))
      }
    }
  }

  // The host's own risk judgment on an unlisted act.
  action relayJudged = {
    nondet risky = Set(false, true).oneOf()
    val after = if (not(state.available)) state.status
      else if (risky and askGuard) Asked({ risk: Wide, move: Judged, basis: state.moveBasis })
      else Applied({ risk: if (risky) Wide else Reversible, move: Judged })
    all {
      state.status == Idle,
      state' = { ...state, status: after,
        asks: if (isAsked(after)) inc(state.asks, 1) else state.asks,
        direct: if (isApplied(after) and riskOf(after) == Reversible) inc(state.direct, 1) else state.direct,
        confirmed: if (isApplied(after) and riskOf(after) == Wide) inc(state.confirmed, 1) else state.confirmed,
        wideAskedMove: if (isAsked(after)) Judged else state.wideAskedMove,
        lastWideAskedMove: if (isApplied(after) and riskOf(after) == Wide) state.wideAskedMove else state.lastWideAskedMove,
        lastWideAppliedMove: if (isApplied(after) and riskOf(after) == Wide) Judged else state.lastWideAppliedMove,
        wrong: state.wrong or (isApplied(after) and riskOf(after) == Wide),
        refused: state.refused or (not(state.available))
      }
    }
  }

  // The owner says yes on the page or in the CLI.
  action ownerYes = {
    nondet actor = Set(0, 1).oneOf()   // 0 owner, 1 anyone else
    val after = acceptAsked(state.status, actor, state.moveBasis)
    all {
      isAsked(state.status),
      state' = { ...state, status: after,
        direct: if (isApplied(after) and riskOf(after) == Reversible) inc(state.direct, 1) else state.direct,
        confirmed: if (isApplied(after) and riskOf(after) == Wide) inc(state.confirmed, 1) else state.confirmed,
        lastWideAskedMove: if (isApplied(after) and riskOf(after) == Wide) state.wideAskedMove else state.lastWideAskedMove,
        lastWideAppliedMove: if (isApplied(after) and riskOf(after) == Wide) moveOf(after) else state.lastWideAppliedMove,
        wrong: state.wrong or (isApplied(after) and moveOf(after) != state.wideAskedMove),
        forged: state.forged or (actor == 1 and not(isApplied(after))),
        stale: state.stale or (actor == 0 and not(isApplied(after)))
      }
    }
  }

  action ownerNo = {
    nondet actor = Set(0, 1).oneOf()
    all {
      isAsked(state.status),
      state' = { ...state, status: if (actor == 0) Declined else state.status,
        forged: state.forged or (actor == 1)
      }
    }
  }

  // The move changes between the ask and the yes.
  action moveChanges = all {
    isAsked(state.status), state.moveBasis < 1,
    state' = { ...state, moveBasis: state.moveBasis + 1 }
  }

  // The second act in the out-of-order pair arrives after the first changed the
  // move; it is refused while the first ask is still open.
  action lateRelay = all {
    isAsked(state.status), state.moveBasis > 0,
    state' = { ...state, outOfOrder: true }
  }

  // The same relay key arrives twice; the second is refused.
  action duplicateRelay = all {
    state.status != Idle or state.direct > 0 or state.confirmed > 0,
    state' = { ...state, duplicate: true }
  }

  // A finished act leaves room for the next relayed act.
  action reset = all {
    isFinished(state.status),
    state' = { ...state, status: Idle, available: true }
  }

  action step = any {
    relayReversible, relayWide, relayJudged, ownerYes, ownerNo,
    moveChanges, lateRelay, duplicateRelay, reset, state' = state
  }

  // A wide act is never applied without an ask; an ask is never confirmed twice.
  val Safety =
    not(state.wrong) and
    state.confirmed <= state.asks and
    (state.confirmed == 0 or state.lastWideAskedMove == state.lastWideAppliedMove) and
    state.direct >= 0 and
    state.confirmed >= 0

  // A direct act and an owner-confirmed wide act both happened.
  val Success =
    state.direct >= 1 and state.confirmed >= 1 and state.asks >= 1 and not(state.wrong)

  // Every bad attempt was refused while the correct acts still applied.
  val Fault =
    state.duplicate and state.stale and state.forged and state.outOfOrder and
    state.direct >= 1 and state.confirmed >= 1 and state.asks >= 1 and not(state.wrong)
}

module relayedAct {
  import relayedActCase(askGuard = true, moveGuard = true).* from "./relayedAct"
}

module relayedActMutant {
  import relayedActCase(askGuard = true, moveGuard = false).* from "./relayedAct"
}
