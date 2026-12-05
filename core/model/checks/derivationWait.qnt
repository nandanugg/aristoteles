// The wait reason is the first blocking fact in the engine's order: admission, a dropped
// finding, the Serial predecessor and observation wait, the Parallel contract, the host
// queue, a paused session, a missing session, capacity, the working observation, then Ready.
// Ready means no staff-session block, not that nobody owes a move. The mutant ignores the
// host queue, so a waiting review behind its head reports Ready. The walk visits every case
// before it finishes.
//
// Registered check (timing, crash).
module derivationWaitCase {
  const queueBlocksOn: bool
  import derivation(
    settlesFound = true, settlesRetained = true, requestedOwesNone = false,
    resultNeedsDone = true, queueBlocks = queueBlocksOn).* from "../lines"

  pure def successCase(facts: Facts, answers: WaitAnswers): bool =
    facts.phase == DSent and facts.assigneeSession == SessionPaused and answers.reason == WPaused
  pure def faultCase(facts: Facts, answers: WaitAnswers): bool =
    facts.phase == DReviewing and facts.reviewWaiting and facts.queue and
      answers.reason == WReviewQueue

  // The case table the conformance replays. The definitions stay in `derivation`.
  pure val cases: List[Facts] = [
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent },
    { ...droppedOpen, own: Attempted(1), observed: Carried(1) },
    { ...droppedOpen, own: Attempted(1) },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorOpen },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorOpenUnsettled },
    { ...baseFacts, parent: SplitParent, order: SerialResult, prior: PriorDroppedSettled },
    { ...baseFacts, parent: SplitParent, order: Parallel, contract: false },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorDroppedUnsettled },
    baseFacts,
    { ...baseFacts, assigneeSession: SessionMissing },
    { ...baseFacts, assigneeSession: SessionPaused },
    { ...baseFacts, assigneeSession: SessionStarting },
    { ...baseFacts, assigneeSession: SessionEnded },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, queue: true },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, capacity: false },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, queue: true, capacity: false },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, reviewerSession: SessionPaused },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, reviewerSession: SessionPaused, capacity: false },
    { ...baseFacts, phase: DWorking, attempt: 2 },
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(2), feedbackCarried: true },
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(1) },
    { ...baseFacts, phase: DRequested, target: WorkTarget },
    { ...baseFacts, phase: DReadyToReview, attempt: 1 },
    { ...baseFacts, phase: DDone },
    splitParent,
    raised,
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorOpen, assigneeSession: SessionMissing },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, queue: true, reviewerSession: SessionPaused },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, reviewerSession: SessionMissing, capacity: false },
    { ...baseFacts, phase: DWorking, attempt: 2, assigneeSession: SessionPaused },
  ]

  var state: {
    index: int, facts: Facts, answers: WaitAnswers, seen: Set[int],
    success: bool, fault: bool, finished: bool,
  }

  action init = state' = {
    index: 0, facts: cases.nth(0), answers: waitAnswers(cases.nth(0)),
    seen: Set(0), success: successCase(cases.nth(0), waitAnswers(cases.nth(0))),
    fault: faultCase(cases.nth(0), waitAnswers(cases.nth(0))), finished: false,
  }
  action advance = all {
    state.index + 1 < cases.length(),
    state' = { ...state, index: state.index + 1,
      facts: cases.nth(state.index + 1), answers: waitAnswers(cases.nth(state.index + 1)),
      seen: state.seen.union(Set(state.index + 1)),
      success: state.success or successCase(cases.nth(state.index + 1),
        waitAnswers(cases.nth(state.index + 1))),
      fault: state.fault or faultCase(cases.nth(state.index + 1),
        waitAnswers(cases.nth(state.index + 1))) }
  }
  action finish = all {
    state.index + 1 == cases.length(),
    state' = { ...state, finished: true }
  }
  action stay = all { state.finished, state' = state }
  action step = any { advance, finish, stay }

  // A waiting review behind the host queue never reports Ready.
  val Safety = (state.facts.phase == DReviewing and state.facts.reviewWaiting and state.facts.queue)
    implies state.answers.reason != WReady
  // A paused session holds its work.
  val Success = state.finished and state.success
  // The host queue is reported before the session and capacity facts.
  val Fault = state.finished and state.fault
}
module derivationWait {
  import derivationWaitCase(queueBlocksOn = true).* from "./derivationWait"
}
module derivationWaitMutant {
  import derivationWaitCase(queueBlocksOn = false).* from "./derivationWait"
}
