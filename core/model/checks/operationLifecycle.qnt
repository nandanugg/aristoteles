// An attempt owns its operations: NotStarted -> Running -> Succeeded | Failed, and a retry
// names the failed one. A crash leaves Running on record; the next attempt's Working.next
// carries the finding that settles it, and a report with no finding is refused.
// Guards: `namesPrevious` (retry) and `foundSettles` (next report). Mutant drops `namesPrevious`.
module operationLifecycleCase {
  const namesPrevious: bool
  const foundSettles: bool
  type Phase = Sent | Working | Done
  type OpStatus = NotStarted | Running | Succeeded | Failed
  type Op = { kind: int, handle: int, attempt: int, status: OpStatus, previous: int, settled: bool }
  var state: {
    phase: Phase, attempt: int, ops: List[Op], failed: bool, crashed: bool,
    found: bool, refusedFresh: bool, fresh: bool, retried: bool,
  }

  action init = state' = { phase: Sent, attempt: 0, ops: [], failed: false, crashed: false,
    found: false, refusedFresh: false, fresh: false, retried: false }

  def hasCurrentRunning: bool = state.ops.foldl(false, (seen, op) =>
    seen or (op.attempt == state.attempt and op.status == Running and not(op.settled)))
  def hasEarlierRunning: bool = state.ops.foldl(false, (seen, op) =>
    seen or (op.attempt < state.attempt and op.status == Running and not(op.settled)))
  def hasRunning: bool = hasCurrentRunning or hasEarlierRunning
  def isCurrentWith(handle: int, status: OpStatus): bool = state.ops.foldl(false, (seen, op) =>
    seen or (op.handle == handle and op.attempt == state.attempt and op.status == status and not(op.settled)))
  def hasOp(handle: int): bool = state.ops.foldl(false, (seen, op) => seen or op.handle == handle)
  def statusOf(handle: int): OpStatus =
    state.ops.foldl(NotStarted, (status, op) => if (op.handle == handle) op.status else status)
  def failedHandle: int =
    state.ops.foldl(0, (handle, op) => if (handle == 0 and op.status == Failed) op.handle else handle)
  def update(handle: int, status: OpStatus): List[Op] = state.ops.foldl([], (acc, op) =>
    acc.append(if (op.handle == handle) { ...op, status: status } else op))

  action begin = all {
    state.phase == Sent, state.attempt == 0, state.ops.length() == 0,
    state' = { ...state, phase: Working, attempt: 1,
      ops: state.ops.append({ kind: 1, handle: 10, attempt: 1, status: NotStarted, previous: 0, settled: false }) },
  }
  action pickup = all { state.phase == Sent, state.attempt == 1, hasRunning,
    state' = { ...state, phase: Working, attempt: 2 } }
  action markRunning = all { state.phase == Working, isCurrentWith(10, NotStarted),
    state' = { ...state, ops: update(10, Running) } }
  action succeed = all { state.phase == Working, isCurrentWith(10, Running),
    state' = { ...state, ops: update(10, Succeeded) } }
  action failOperation = all { state.phase == Working, isCurrentWith(10, Running),
    state' = { ...state, ops: update(10, Failed), failed: true } }
  action retry = all {
    state.phase == Working, failedHandle != 0, not(state.retried), not(hasOp(11)),
    state' = { ...state, ops: state.ops.append({ kind: 1, handle: 11, attempt: state.attempt,
      status: NotStarted, previous: if (namesPrevious) failedHandle else 0, settled: false }), retried: true },
  }
  action retryRun = all { state.phase == Working, isCurrentWith(11, NotStarted),
    state' = { ...state, ops: update(11, Running) } }
  action retrySucceed = all { state.phase == Working, isCurrentWith(11, Running),
    state' = { ...state, ops: update(11, Succeeded) } }
  action crash = all { state.phase == Working, hasCurrentRunning,
    state' = { ...state, phase: Sent, crashed: true } }
  action foundSettlesRunning = all {
    state.phase == Working, not(hasCurrentRunning), hasEarlierRunning, foundSettles,
    state' = { ...state, phase: Done, found: true, ops: state.ops.foldl([], (acc, op) =>
      acc.append(if (op.attempt < state.attempt and op.status == Running) { ...op, settled: true } else op)) },
  }
  action reportFresh = all {
    state.phase == Working, not(hasCurrentRunning), hasEarlierRunning,
    if (foundSettles) state' = { ...state, refusedFresh: true }
    else state' = { ...state, phase: Done, fresh: true },
  }
  action finish = all {
    state.phase == Working, not(hasCurrentRunning), not(hasEarlierRunning),
    statusOf(10) == Succeeded or statusOf(11) == Succeeded,
    state' = { ...state, phase: Done },
  }
  action step = any { begin, pickup, markRunning, succeed, failOperation, retry, retryRun,
    retrySucceed, crash, foundSettlesRunning, reportFresh, finish, state' = state }

  pure def retryNamed: bool = state.ops.indices().forall(i =>
    i == 0 or state.ops[i - 1].status != Failed or state.ops[i].previous != 0)
  val Safety = all { retryNamed, not(state.fresh), state.phase != Done or not(hasRunning) }
  val Success = state.phase == Done and statusOf(10) == Succeeded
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
