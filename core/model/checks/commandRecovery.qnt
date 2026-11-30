// A review command is issued against one committed result. Its receipt is durable and
// named by the rule, so a capture survives a restore and is never observed a second time.
// A command that was issued but whose reply was lost is simply run again once no live
// runner holds its execution guard. The guard is released when the runner dies.
//
// `exclusive` is the guard. Without it a second scheduler starts the same command while
// the first is still live, so one rule is observed twice.
module commandRecoveryCase {
  const exclusive: bool
  type Phase = ReadyToReview | Reviewing
  type Receipt = { rule: int, issued: bool, lost: bool, captured: bool, running: bool }
  var state: {
    phase: Phase,
    rules: Set[int],
    receipts: Set[Receipt],
    effects: List[int],
    replyLost: bool,
    restored: bool,
    overlap: bool
  }

  pure def receipt(rule: int, receipts: Set[Receipt]): Receipt =
    receipts.filter(r => r.rule == rule).fold(
      { rule: rule, issued: false, lost: false, captured: false, running: false },
      (found, r) => r)

  pure def replace(r: Receipt, receipts: Set[Receipt]): Set[Receipt] =
    receipts.filter(other => other.rule != r.rule).union(Set(r))

  pure def allCaptured(receipts: Set[Receipt], rules: Set[int]): bool =
    rules.forall(rule => receipt(rule, receipts).captured)

  action init = state' = {
    phase: ReadyToReview,
    rules: Set(1, 2),
    receipts: Set(),
    effects: [],
    replyLost: false,
    restored: false,
    overlap: false
  }

  // A fresh command starts. A receipt with no capture and no live guard is a lost reply
  // and is run again; a live guard forbids a second start.
  action start = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      state.phase == ReadyToReview,
      not(current.captured),
      not(current.running) or not(exclusive),
      state' = { ...state,
        receipts: replace({ ...current, issued: true, lost: false, running: true }, state.receipts),
        effects: state.effects.append(rule),
        overlap: state.overlap or current.running }
    }
  }

  action capture = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      current.running,
      not(current.captured),
      state' = { ...state,
        receipts: replace({ ...current, captured: true, running: false }, state.receipts) }
    }
  }

  // The runner died with no capture: the kernel releases its guard and the receipt stays
  // issued without a result, so the next scheduler may run it again.
  action loseReply = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      current.running,
      not(current.captured),
      not(state.replyLost),
      state' = { ...state, replyLost: true,
        receipts: replace({ ...current, lost: true, running: false }, state.receipts) }
    }
  }

  action restore = all {
    not(state.restored),
    state' = { ...state, restored: true }
  }

  action startReview = all {
    state.phase == ReadyToReview,
    allCaptured(state.receipts, state.rules),
    state' = { ...state, phase: Reviewing }
  }

  action step = any { start, capture, loseReply, restore, startReview, state' = state }

  // One execution guard per command run: no second live run of the same receipt.
  val Safety = not(state.overlap)
  // Both commands were captured on their first run and the result entered review.
  val Success = state.phase == Reviewing and allCaptured(state.receipts, state.rules) and
    state.effects.length() == 2 and not(state.replyLost)
  // One reply was lost; after the restore the command was simply run again.
  val Fault = state.replyLost and state.restored and state.phase == Reviewing and
    allCaptured(state.receipts, state.rules) and state.effects.length() == 3
}
module commandRecovery {
  import commandRecoveryCase(exclusive = true).* from "./commandRecovery"
}
module commandRecoveryMutant {
  import commandRecoveryCase(exclusive = false).* from "./commandRecovery"
}
