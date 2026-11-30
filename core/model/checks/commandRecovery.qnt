// A review command is issued against one committed result. Its receipt is durable and
// named by the rule, so a lost reply is reconciliation work and is never a fresh start.
//
// `durable` is the guard: the issued marker survives a restore. Without it a restore
// forgets the issuance, the runner sees NotStarted and repeats the external effect.
module commandRecoveryCase {
  const durable: bool
  type Phase = ReadyToReview | Reviewing
  type Receipt = { rule: int, issued: bool, captured: bool }
  var state: {
    phase: Phase,
    rules: Set[int],
    receipts: Set[Receipt],
    effects: List[int],
    replyLost: bool,
    restored: bool,
    reconciled: bool,
    forgot: bool
  }

  pure def receipt(rule: int, receipts: Set[Receipt]): Receipt =
    receipts.filter(r => r.rule == rule).fold(
      { rule: rule, issued: false, captured: false },
      (found, r) => r)

  pure def replace(r: Receipt, receipts: Set[Receipt]): Set[Receipt] =
    receipts.filter(other => other.rule != r.rule).union(Set(r))

  pure def allIssued(receipts: Set[Receipt], rules: Set[int]): bool =
    rules.forall(rule => receipt(rule, receipts).issued)

  pure def allCaptured(receipts: Set[Receipt], rules: Set[int]): bool =
    rules.forall(rule => receipt(rule, receipts).captured)

  pure def distinct(effects: List[int]): int =
    effects.foldl(Set(), (seen, rule) => seen.union(Set(rule))).size()

  action init = state' = {
    phase: ReadyToReview,
    rules: Set(1, 2),
    receipts: Set(),
    effects: [],
    replyLost: false,
    restored: false,
    reconciled: false,
    forgot: false
  }

  // The runner starts a command only when the receipt says it was never issued.
  action start = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      state.phase == ReadyToReview,
      not(current.issued),
      state' = { ...state,
        receipts: replace({ ...current, issued: true }, state.receipts),
        effects: state.effects.append(rule) }
    }
  }

  action capture = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      current.issued,
      not(current.captured),
      state' = { ...state, receipts: replace({ ...current, captured: true }, state.receipts) }
    }
  }

  // The call reached the target but the reply never came back.
  action loseReply = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      current.issued,
      not(current.captured),
      not(state.replyLost),
      state' = { ...state, replyLost: true }
    }
  }

  action restore = all {
    not(state.restored),
    state' = if (durable)
      { ...state, restored: true }
    else
      { ...state, restored: true, forgot: allIssued(state.receipts, state.rules),
        receipts: state.receipts.map(r => { ...r, issued: false }) }
  }

  action reconcile = all {
    state.replyLost,
    not(state.reconciled),
    state' = { ...state, reconciled: true }
  }

  action startReview = all {
    state.phase == ReadyToReview,
    allCaptured(state.receipts, state.rules),
    not(state.replyLost),
    state' = { ...state, phase: Reviewing }
  }

  action step = any { start, capture, loseReply, restore, reconcile, startReview, state' = state }

  // A rule is executed at most once, and a restore never forgets an issued command.
  val Safety = all {
    not(state.forgot),
    state.effects.length() == distinct(state.effects)
  }
  // Both commands were captured and the result entered review.
  val Success = state.phase == Reviewing and allCaptured(state.receipts, state.rules) and
    state.effects.length() == 2
  // One reply was lost: the result waits for reconciliation and was not started again.
  val Fault = state.replyLost and state.reconciled and state.phase == ReadyToReview and
    state.effects.length() == 2
}
module commandRecovery {
  import commandRecoveryCase(durable = true).* from "./commandRecovery"
}
module commandRecoveryMutant {
  import commandRecoveryCase(durable = false).* from "./commandRecovery"
}
