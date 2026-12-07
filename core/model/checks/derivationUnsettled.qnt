// Every attempt's finding duty is settled by exactly the carried result or finding the one
// rule names: a crashed attempt is observed, a carried result settles only its own attempt,
// a drop's finding settles the attempt it reports, a Brief raise's finding settles the attempt
// it names while a Work raise's finding settles only the replaced attempt, and an inherited
// Split attempt rides the tree at any depth. A review return marks the attempt it hands back,
// keeping the earlier attempt settled; a later attempt that merely carries the same feedback
// is not marked, so a crash before its report still owes the observation. `settlesFoundOn` is
// the 9B M1 rule; the mutant ignores a found report and leaves the attempt unsettled. The walk
// visits every case before it finishes, so the replay sees the whole table.
//
// Registered check (crash, partial execution).
module derivationUnsettledCase {
  const settlesFoundOn: bool
  import derivation(
    settlesFound = settlesFoundOn, settlesRetained = true, requestedOwesNone = false,
    resultNeedsDone = true, queueBlocks = true).* from "../lines"

  pure def successCase(facts: Facts, answers: UnsettledAnswers): bool =
    (facts.own == Attempted(1) and facts.previous == Carried(1) and
      answers.own == NoAttempt and answers.observe == NoAttempt) or
    // A Work raise's finding observes the attempt it replaced, not the raised attempt, so the
    // raised attempt still owes its finding to the drop.
    (facts.phase == DRaised and facts.cause == CWork and facts.found and
      facts.own == Attempted(2) and answers.observe == Attempted(2) and answers.drop == Attempted(2)) or
    // A Brief raise's finding observes the started attempt the raise names and settles it.
    (facts.phase == DRaised and facts.cause == CBrief and facts.found and
      facts.own == Attempted(1) and answers.observe == NoAttempt and answers.drop == NoAttempt) or
    // A review return keeps the reviewed result as its own previous result; the replaced
    // attempt was already observed.
    (facts.phase == DWorking and returned(facts) and facts.attempt == 2 and
      answers.observe == facts.inherited and answers.drop == Attempted(2)) or
    // A later attempt that carries the review feedback names a different attempt, so it owes
    // the crashed attempt's observation.
    (facts.phase == DWorking and facts.attempt == 3 and facts.feedbackCarried and
      not(returned(facts)) and facts.previous == NoCarry and answers.observe == Attempted(2))
  pure def faultCase(facts: Facts, answers: UnsettledAnswers): bool =
    facts.phase == DDropped and facts.found and
      answers.own == NoAttempt and answers.drop == NoAttempt

  // The case table the conformance replays. The definitions stay in `derivation`.
  pure val cases: List[Facts] = [
    baseFacts,
    { ...baseFacts, own: Attempted(1) },
    { ...baseFacts, own: Attempted(1), previous: Carried(1) },
    { ...baseFacts, own: Attempted(1), previous: Carried(2) },
    { ...childFacts, parent: SplitParent, inherited: Attempted(1) },
    { ...childFacts, parent: SplitParent, inherited: Attempted(1), own: Attempted(2) },
    { ...childFacts, parent: SplitParent, inherited: Attempted(1), own: Attempted(2), previous: Carried(2) },
    { ...childFacts, parent: SplitParent, inherited: Attempted(1), outer: 1 },
    { ...childFacts, parent: SplitParent, inherited: Attempted(2), outer: 1 },
    { ...baseFacts, phase: DWorking, attempt: 2 },
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(1) },
    { ...baseFacts, phase: DWorking, attempt: 3, previous: Carried(2) },
    // The review return keeps the reviewed result as its own previous result; the attempt it
    // replaced was settled when this attempt began.
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(2), feedbackCarried: true },
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(1), feedbackCarried: true },
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(2), feedbackCarried: true, parent: SplitParent, inherited: Attempted(3) },
    // A later attempt carries the review feedback but names an earlier attempt, so the
    // crashed attempt it replaced is unsettled and must be observed before fresh work.
    { ...baseFacts, phase: DWorking, attempt: 3, feedbackCarried: true },
    { ...baseFacts, phase: DWorking, attempt: 3, previous: Carried(2), feedbackCarried: true },
    { ...baseFacts, phase: DWorking, attempt: 3, previous: Carried(3), feedbackCarried: true },
    raised,
    { ...raised, found: true },
    { ...raisedBrief, found: true },
    { ...raised, own: Attempted(2), found: true },
    { ...raised, retained: Carried(1), fixDue: true },
    { ...raised, retained: Carried(2), fixDue: true },
    splitParent,
    { ...splitParent, own: NoAttempt },
    { ...droppedOpen, found: true },
    { ...droppedOpen, own: Attempted(1), observed: Carried(1) },
    { ...droppedOpen, own: Attempted(1), observed: Carried(2) },
    { ...droppedOpen, own: Attempted(1) },
    { ...baseFacts, phase: DReadyToReview, attempt: 1 },
    { ...baseFacts, phase: DReviewing, attempt: 1, reviewWaiting: true },
    { ...baseFacts, phase: DReadyToReview, taskWork: DParent, collected: true },
    { ...baseFacts, phase: DReviewing, taskWork: DParent, collected: true, reviewWaiting: true },
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent, own: Attempted(1) },
    { ...baseFacts, phase: DDropped, membership: ReplacedMember, parent: PreviousParent, own: Attempted(1) },
    { ...baseFacts, phase: DDone },
    { ...baseFacts, phase: DRequested, work: WorkAttempt },
    { ...baseFacts, phase: DWorking, attempt: 2, previous: Carried(1), parent: SplitParent, inherited: Attempted(3) },
    { ...childFacts, phase: DRaised, parent: SplitParent, inherited: Attempted(1) },
    { ...childFacts, phase: DDropped, parent: SplitParent, inherited: Attempted(1) },
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent, phase: DWorking, attempt: 2 },
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent, phase: DReadyToReview, attempt: 1 },
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent, phase: DRequested, work: WorkAttempt },
    { ...droppedOpen, taskWork: DParent, own: Attempted(1), observed: Carried(2) },
  ]

  var state: {
    index: int, facts: Facts, answers: UnsettledAnswers, seen: Set[int],
    success: bool, fault: bool, finished: bool,
  }

  action init = state' = {
    index: 0, facts: cases.nth(0), answers: unsettledAnswers(cases.nth(0)),
    seen: Set(0), success: successCase(cases.nth(0), unsettledAnswers(cases.nth(0))),
    fault: faultCase(cases.nth(0), unsettledAnswers(cases.nth(0))), finished: false,
  }
  action advance = all {
    state.index + 1 < cases.length(),
    state' = { ...state, index: state.index + 1,
      facts: cases.nth(state.index + 1),
      answers: unsettledAnswers(cases.nth(state.index + 1)),
      seen: state.seen.union(Set(state.index + 1)),
      success: state.success or successCase(cases.nth(state.index + 1),
        unsettledAnswers(cases.nth(state.index + 1))),
      fault: state.fault or faultCase(cases.nth(state.index + 1),
        unsettledAnswers(cases.nth(state.index + 1))) }
  }
  action finish = all {
    state.index + 1 == cases.length(),
    state' = { ...state, finished: true }
  }
  action stay = all { state.finished, state' = state }
  action step = any { advance, finish, stay }

  // A raise's or drop's finding settles the attempt it reports. A Brief raise's finding
  // settles the attempt it names; a Work raise's finding settles only the attempt it replaced,
  // so the raised attempt still owes its own finding. A review return keeps the reviewed
  // result as its own previous result: the answer is only the inherited ancestor duty, if
  // any. A later attempt carrying that feedback names a different attempt, so it still owes
  // the attempt it replaced.
  val Safety =
    (not(state.facts.found) or state.answers.own == NoAttempt) and
    (not(state.facts.phase == DRaised and state.facts.cause == CWork and state.facts.found) or
      (state.answers.observe == state.facts.own and state.answers.drop == state.facts.own)) and
    (not(state.facts.phase == DRaised and state.facts.cause == CBrief and state.facts.found) or
      (state.answers.observe == NoAttempt and state.answers.drop == NoAttempt)) and
    (not(state.facts.phase == DWorking and returned(state.facts)) or
      state.answers.observe == state.facts.inherited) and
    (not(state.facts.phase == DWorking and state.facts.feedbackCarried and
        not(returned(state.facts)) and state.facts.previous == NoCarry) or
      state.answers.observe == Attempted(state.facts.attempt - 1))
  // A carried result settles the crashed attempt it reports and the next report owes nothing.
  val Success = state.finished and state.success
  // A dropped attempt with a finding owes no second finding.
  val Fault = state.finished and state.fault
}
module derivationUnsettled {
  import derivationUnsettledCase(settlesFoundOn = true).* from "./derivationUnsettled"
}
module derivationUnsettledMutant {
  import derivationUnsettledCase(settlesFoundOn = false).* from "./derivationUnsettled"
}
