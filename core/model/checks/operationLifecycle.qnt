// An attempt owns its operations. A publish, PR or deploy begins NotStarted, runs, and ends
// Succeeded or Failed with evidence; a retry is a new operation that names the failed one.
// A network failure fails the running operation, a partial execution retries it, and a crash
// leaves Running on record: the next attempt's finding settles it, and a report with no
// finding is refused instead of silently forgetting it.
//
// `namesPrevious` is the retry guard, `foundSettles` the next-attempt guard. The mutant drops
// the retry guard, so a retry lands with no predecessor and breaks Safety.
module operationLifecycleCase {
  const namesPrevious: bool
  const foundSettles: bool
  type Phase = Sent | Working | Done
  type OpStatus = NotStarted | Running | Succeeded | Failed
  type Op = { kind: int, handle: int, status: OpStatus, previous: int, settled: bool }
  var state: {
    phase: Phase, ops: List[Op], failed: bool, crashed: bool,
    found: bool, refusedFresh: bool, fresh: bool, retried: bool,
  }

  action init = state' = { phase: Sent, ops: [], failed: false, crashed: false,
    found: false, refusedFresh: false, fresh: false, retried: false }

  def hasRunning: bool =
    state.ops.foldl(false, (seen, op) => seen or (op.status == Running and not(op.settled)))
  def statusOf(handle: int): OpStatus =
    state.ops.foldl(NotStarted, (status, op) => if (op.handle == handle) op.status else status)
  def failedHandle: int =
    state.ops.foldl(0, (handle, op) => if (handle == 0 and op.status == Failed) op.handle else handle)
  def update(handle: int, status: OpStatus): List[Op] =
    state.ops.foldl([], (acc, op) =>
      acc.append(if (op.handle == handle) { ...op, status: status } else op))

  action begin = all {
    state.phase == Sent, state.ops.length() == 0,
    state' = { ...state, phase: Working,
      ops: state.ops.append({ kind: 1, handle: 10, status: NotStarted, previous: 0, settled: false }) },
  }
  action markRunning = all {
    state.phase == Working, statusOf(10) == NotStarted,
    state' = { ...state, ops: update(10, Running) },
  }
  action succeed = all {
    state.phase == Working, statusOf(10) == Running,
    state' = { ...state, ops: update(10, Succeeded) },
  }
  // The external effect fails and the event keeps its evidence.
  action failOperation = all {
    state.phase == Working, statusOf(10) == Running,
    state' = { ...state, ops: update(10, Failed), failed: true },
  }
  // A retry is a new operation; with the guard on it names the failed operation it retries.
  action retry = all {
    state.phase == Working, failedHandle != 0, not(state.retried), statusOf(11) == NotStarted,
    state' = { ...state, ops: state.ops.append({ kind: 1, handle: 11, status: NotStarted,
      previous: if (namesPrevious) failedHandle else 0, settled: false }), retried: true },
  }
  action retryRun = all {
    state.phase == Working, statusOf(11) == NotStarted,
    state' = { ...state, ops: update(11, Running) },
  }
  action retrySucceed = all {
    state.phase == Working, statusOf(11) == Running,
    state' = { ...state, ops: update(11, Succeeded) },
  }
  // The attempt dies with its operation Running; the record keeps it.
  action crash = all {
    state.phase == Working, hasRunning,
    state' = { ...state, phase: Sent, crashed: true },
  }
  // The next attempt's finding settles the running operation.
  action foundSettlesRunning = all {
    state.phase == Sent, hasRunning, foundSettles,
    state' = { ...state, phase: Working, found: true, ops: state.ops.foldl([], (acc, op) =>
      acc.append(if (op.status == Running) { ...op, settled: true } else op)) },
  }
  // A report with no finding is refused while a Running operation stands. Without the guard
  // it silently forgets the operation, which Safety refuses.
  action reportFresh = all {
    state.phase == Sent, hasRunning,
    if (foundSettles) state' = { ...state, refusedFresh: true }
    else state' = { ...state, phase: Working, fresh: true },
  }
  action finish = all {
    state.phase == Working, statusOf(10) == Succeeded or statusOf(11) == Succeeded,
    state' = { ...state, phase: Done },
  }
  action step = any { begin, markRunning, succeed, failOperation, retry, retryRun,
    retrySucceed, crash, foundSettlesRunning, reportFresh, finish, state' = state }

  // Every operation after a failed one names the operation it retries.
  pure def retryNamed: bool = state.ops.indices().forall(i =>
    i == 0 or state.ops[i - 1].status != Failed or state.ops[i].previous != 0)
  val Safety = all { retryNamed, not(state.fresh), state.phase != Done or not(hasRunning) }
  val Success = state.phase == Done and statusOf(10) == Succeeded
  // Failed with evidence, a named retry, a crash while Running, the refused fresh report and
  // the next attempt's finding that settles it.
  val Fault = state.failed and state.retried and state.crashed and state.found and
    state.refusedFresh and retryNamed and
    state.ops.foldl(false, (settled, op) => settled or op.settled)
}
module operationLifecycle {
  import operationLifecycleCase(namesPrevious = true, foundSettles = true).* from "./operationLifecycle"
}
module operationLifecycleMutant {
  import operationLifecycleCase(namesPrevious = false, foundSettles = true).* from "./operationLifecycle"
}
