// A review command is issued against one committed result. Its receipt is durable and
// named by the rule, so a capture survives a restore and is never observed a second time.
// A command that was issued but whose reply was lost is simply run again: a review
// command only observes the target, so a second run is the whole recovery.
//
// `rerun` is the guard. Without it an issued receipt is presented as unconfirmed, the
// runner refuses to start it again and the review never begins.
module commandRecoveryCase {
  const rerun: bool
  type Phase = ReadyToReview | Reviewing
  type Receipt = { rule: int, issued: bool, lost: bool, captured: bool }
  var state: {
    phase: Phase,
    rules: Set[int],
    receipts: Set[Receipt],
    effects: List[int],
    replyLost: bool,
    restored: bool,
    stuck: bool
  }

  pure def receipt(rule: int, receipts: Set[Receipt]): Receipt =
    receipts.filter(r => r.rule == rule).fold(
      { rule: rule, issued: false, lost: false, captured: false },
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
    stuck: false
  }

  // A never-issued command starts; a command whose reply was lost starts again when the
  // re-run is permitted. Starting the re-run uses up that lost reply.
  action start = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      state.phase == ReadyToReview,
      not(current.captured),
      not(current.issued) or (rerun and current.lost),
      state' = { ...state,
        receipts: replace({ ...current, issued: true, lost: false }, state.receipts),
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
      state' = { ...state, replyLost: true,
        receipts: replace({ ...current, lost: true }, state.receipts) }
    }
  }

  action restore = all {
    not(state.restored),
    state' = { ...state, restored: true }
  }

  // Without the re-run the issued receipt is shown as unconfirmed and never starts again.
  action block = {
    nondet rule = state.rules.oneOf()
    val current = receipt(rule, state.receipts)
    all {
      not(rerun),
      state.restored,
      current.issued,
      current.lost,
      not(current.captured),
      state' = { ...state, stuck: true }
    }
  }

  action startReview = all {
    state.phase == ReadyToReview,
    allCaptured(state.receipts, state.rules),
    state' = { ...state, phase: Reviewing }
  }

  action step = any { start, capture, loseReply, restore, block, startReview, state' = state }

  // No issued receipt is ever presented as unconfirmed.
  val Safety = not(state.stuck)
  // Both commands were captured on their first run and the result entered review.
  val Success = state.phase == Reviewing and allCaptured(state.receipts, state.rules) and
    state.effects.length() == 2
  // One reply was lost; after the restore the command was simply run again.
  val Fault = state.replyLost and state.restored and state.phase == Reviewing and
    allCaptured(state.receipts, state.rules) and state.effects.length() == 3
}
module commandRecovery {
  import commandRecoveryCase(rerun = true).* from "./commandRecovery"
}
module commandRecoveryMutant {
  import commandRecoveryCase(rerun = false).* from "./commandRecovery"
}
