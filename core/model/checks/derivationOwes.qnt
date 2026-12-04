// Every phase names its default duty and its by-duty set from the one wait line; a requested
// stop follows its target, a dropped task owes its sender only while its finding is missing,
// a replaced task owes nobody, and a move is possible only for the authority the due-step
// guards admit (admission, observation wait, live session, capacity, queue, fix duty). The
// mutant makes a requested stop owe nobody instead of its target's party. The walk visits
// every case before it finishes.
//
// Registered check (human intervention, out of order).
module derivationOwesCase {
  const requestedOwesNoneOn: bool
  import derivation(
    settlesFound = true, settlesRetained = true, requestedOwesNone = requestedOwesNoneOn,
    resultNeedsDone = true, queueBlocks = true).* from "../lines"

  pure def successCase(facts: Facts, answers: OwesAnswers): bool =
    facts.phase == DSent and answers.owed == PartyAssignee and
      answers.parties.contains(PartySender) and answers.possible.contains(PartyAssignee)
  pure def faultCase(facts: Facts, answers: OwesAnswers): bool =
    facts.phase == DRaised and answers.owed == PartyNone and
      answers.parties.contains(PartyPipeline) and answers.parties.contains(PartyOwner)

  // The case table the conformance replays. The definitions stay in `derivation`.
  pure val cases: List[Facts] = [
    baseFacts,
    { ...childFacts, parent: SplitParent, order: SerialFinished, prior: PriorOpen },
    { ...baseFacts, phase: DWorking, attempt: 1 },
    { ...baseFacts, phase: DWorking, attempt: 1, assigneeSession: SessionPaused },
    { ...baseFacts, phase: DReadyToReview, attempt: 1 },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, queue: true },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true, capacity: false },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: false },
    { ...baseFacts, phase: DDone },
    splitParent,
    { ...raised, retained: Carried(1), fixDue: true },
    { ...raised, retained: Carried(1), ownerEligible: true, fixDue: true },
    { ...raised, reason: RTooBig },
    { ...raised, reason: RTooBig, retained: Carried(1), fixPending: true, fixDue: false },
    { ...childFacts, parent: SplitParent, phase: DRaised, own: Attempted(1), reason: RTooBig },
    { ...raised, retained: Carried(1), ownerEligible: true, fixPending: true, fixDue: true },
    { ...baseFacts, phase: DRequested, target: WorkTarget },
    { ...baseFacts, phase: DRequested, target: ReviewTarget },
    { ...droppedOpen, own: Attempted(1) },
    { ...droppedOpen, own: Attempted(1), observed: Carried(1) },
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent, own: Attempted(1) },
    { ...childFacts, parent: SplitParent, order: Parallel, contract: false },
    { ...childFacts, parent: SplitParent, order: SerialFinished, prior: PriorDroppedUnsettled },
    { ...childFacts, parent: SplitParent, phase: DRaised, own: Attempted(1), reason: RInterference },
    { ...childFacts, parent: SplitParent, phase: DRaised, own: Attempted(1), retained: Carried(1), reason: RNoRule, ownerEligible: true, fixDue: true },
    { ...childFacts, parent: SplitParent, phase: DRaised, own: Attempted(1), reason: RContractWrong, retained: Carried(1), fixGuidance: true, fixDue: false, contractFixDue: true, ownerEligible: true, contract: true },
  ]

  var state: {
    index: int, facts: Facts, answers: OwesAnswers, seen: Set[int],
    success: bool, fault: bool, finished: bool,
  }

  action init = state' = {
    index: 0, facts: cases.nth(0), answers: owesAnswers(cases.nth(0)),
    seen: Set(0), success: successCase(cases.nth(0), owesAnswers(cases.nth(0))),
    fault: faultCase(cases.nth(0), owesAnswers(cases.nth(0))), finished: false,
  }
  action advance = all {
    state.index + 1 < cases.length(),
    state' = { ...state, index: state.index + 1,
      facts: cases.nth(state.index + 1), answers: owesAnswers(cases.nth(state.index + 1)),
      seen: state.seen.union(Set(state.index + 1)),
      success: state.success or successCase(cases.nth(state.index + 1),
        owesAnswers(cases.nth(state.index + 1))),
      fault: state.fault or faultCase(cases.nth(state.index + 1),
        owesAnswers(cases.nth(state.index + 1))) }
  }
  action finish = all {
    state.index + 1 == cases.length(),
    state' = { ...state, finished: true }
  }
  action stay = all { state.finished, state' = state }
  action step = any { advance, finish, stay }

  // A requested stop names the party that confirms it, never nobody.
  val Safety = (state.facts.phase == DRequested and state.facts.membership == CurrentMember) implies
    state.answers.owed == (if (state.facts.target == WorkTarget) PartyAssignee else PartyReviewer)
  // The sent assignee reports and the sender may split or drop.
  val Success = state.finished and state.success
  // A raised task has no default duty but names the pipeline and owner among its parties.
  val Fault = state.finished and state.fault
}
module derivationOwes {
  import derivationOwesCase(requestedOwesNoneOn = false).* from "./derivationOwes"
}
module derivationOwesMutant {
  import derivationOwesCase(requestedOwesNoneOn = true).* from "./derivationOwes"
}
