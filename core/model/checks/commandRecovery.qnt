// A review command's execution guard is exclusive: while a live runner holds it, no
// second scheduler starts the same receipt. A runner that dies before saving releases
// the guard, and the issued receipt is run again once (B20). `exclusive` is the guard;
// without it one receipt is run twice at the same time.
module commandRecoveryCase {
  const exclusive: bool
  type Phase = ReadyToReview | Reviewing
  type Receipt = { rule: int, captured: bool, running: bool }
  var state: {
    phase: Phase, rules: Set[int], receipts: Set[Receipt],
    effects: List[int], replyLost: bool, overlap: bool
  }
  pure def receipt(rule: int, receipts: Set[Receipt]): Receipt =
    receipts.filter(r => r.rule == rule).fold({ rule: rule, captured: false, running: false },
      (found, r) => r)
  pure def replace(r: Receipt, receipts: Set[Receipt]): Set[Receipt] =
    receipts.filter(other => other.rule != r.rule).union(Set(r))
  pure def allCaptured(receipts: Set[Receipt], rules: Set[int]): bool =
    rules.forall(rule => receipt(rule, receipts).captured)
  action init = state' = {
    phase: ReadyToReview, rules: Set(1, 2), receipts: Set(), effects: [],
    replyLost: false, overlap: false }
  // A fresh receipt is issued and its guard held. A dead runner's receipt starts again
  // only when no live guard holds it; a captured receipt never starts again.
  action start = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      state.phase == ReadyToReview, not(current.captured),
      not(current.running) or not(exclusive),
      state' = { ...state, receipts: replace({ ...current, running: true }, state.receipts),
        effects: state.effects.append(rule), overlap: state.overlap or current.running }
    }
  }
  action capture = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      current.running, not(current.captured),
      state' = { ...state,
        receipts: replace({ ...current, captured: true, running: false }, state.receipts) }
    }
  }
  // The runner died before saving: the kernel releases its guard, so the next scheduler
  // runs the issued receipt again.
  action loseReply = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      current.running, not(current.captured), not(state.replyLost),
      state' = { ...state, replyLost: true,
        receipts: replace({ ...current, running: false }, state.receipts) }
    }
  }
  action startReview = all {
    state.phase == ReadyToReview, allCaptured(state.receipts, state.rules),
    state' = { ...state, phase: Reviewing }
  }
  action step = any { start, capture, loseReply, startReview, state' = state }
  // One execution guard per receipt: no second live run of the same receipt.
  val Safety = not(state.overlap)
  // Both commands were captured on their first run.
  val Success = state.phase == Reviewing and allCaptured(state.receipts, state.rules) and
    state.effects.length() == 2 and not(state.replyLost)
  // One reply was lost; the released guard let the same receipt run again once.
  val Fault = state.replyLost and state.phase == Reviewing and
    allCaptured(state.receipts, state.rules) and state.effects.length() == 3
}
module commandRecovery {
  import commandRecoveryCase(exclusive = true).* from "./commandRecovery"
}
module commandRecoveryMutant {
  import commandRecoveryCase(exclusive = false).* from "./commandRecovery"
}
