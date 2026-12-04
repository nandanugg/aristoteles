// The start gate is exactly membership, the parent's current Split partition and read, the
// Serial order and need, and the Parallel contract. A Serial Finished part starts on a
// dropped predecessor; a Serial Result part waits for Done. An observation wait is a
// separate start refusal after admission. The mutant lets a Result part start on a dropped
// predecessor. The walk visits every case before it finishes.
//
// Registered check (dependency failure, config changes).
module derivationAdmissionCase {
  const resultNeedsDoneOn: bool
  import derivation(
    settlesFound = true, settlesRetained = true, requestedOwesNone = false,
    resultNeedsDone = resultNeedsDoneOn, queueBlocks = true).* from "../lines"

  pure def successCase(facts: Facts, answers: AdmissionAnswers): bool =
    facts.order == SerialFinished and facts.prior == PriorDroppedSettled and
      answers.admission == AReady and answers.mayStart
  pure def faultCase(facts: Facts, answers: AdmissionAnswers): bool =
    facts.order == SerialResult and facts.prior == PriorDroppedSettled and
      answers.admission == APredecessor and not(answers.mayStart)

  // The case table the conformance replays. The definitions stay in `derivation`.
  pure val cases: List[Facts] = [
    baseFacts,
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorDone },
    { ...baseFacts, parent: SplitParent, order: SerialResult, prior: PriorDone },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorDroppedSettled },
    { ...baseFacts, parent: SplitParent, order: SerialResult, prior: PriorDroppedSettled },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorDroppedUnsettled },
    { ...baseFacts, parent: SplitParent, order: SerialResult, prior: PriorDroppedUnsettled },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorOpen },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorOpenUnsettled },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorMissing },
    { ...baseFacts, parent: SplitParent, order: SerialFinished, prior: PriorUnread },
    { ...baseFacts, parent: OtherParent, order: SerialFinished },
    { ...baseFacts, parent: StaleParent, order: SerialFinished },
    { ...baseFacts, membership: ReplacedMember, parent: PreviousParent },
    { ...baseFacts, membership: ReplacedMember, parent: SplitParent, nested: true, order: SerialFinished, prior: PriorDroppedUnsettled },
    { ...baseFacts, parent: SplitParent, order: Parallel, contract: true },
    { ...baseFacts, parent: SplitParent, order: Parallel, contract: false },
    { ...baseFacts, parent: SplitParent, order: Independent },
  ]

  var state: {
    index: int, facts: Facts, answers: AdmissionAnswers, seen: Set[int],
    success: bool, fault: bool, finished: bool,
  }

  action init = state' = {
    index: 0, facts: cases.nth(0), answers: admissionAnswers(cases.nth(0)),
    seen: Set(0), success: successCase(cases.nth(0), admissionAnswers(cases.nth(0))),
    fault: faultCase(cases.nth(0), admissionAnswers(cases.nth(0))), finished: false,
  }
  action advance = all {
    state.index + 1 < cases.length(),
    state' = { ...state, index: state.index + 1,
      facts: cases.nth(state.index + 1),
      answers: admissionAnswers(cases.nth(state.index + 1)),
      seen: state.seen.union(Set(state.index + 1)),
      success: state.success or successCase(cases.nth(state.index + 1),
        admissionAnswers(cases.nth(state.index + 1))),
      fault: state.fault or faultCase(cases.nth(state.index + 1),
        admissionAnswers(cases.nth(state.index + 1))) }
  }
  action finish = all {
    state.index + 1 == cases.length(),
    state' = { ...state, finished: true }
  }
  action stay = all { state.finished, state' = state }
  action step = any { advance, finish, stay }

  // A Serial Result part never admits Ready on a dropped predecessor.
  val Safety = (state.facts.order == SerialResult and
    (state.facts.prior == PriorDroppedSettled or state.facts.prior == PriorDroppedUnsettled))
    implies state.answers.admission == APredecessor
  // A Serial Finished part starts after a settled dropped predecessor.
  val Success = state.finished and state.success
  // A Serial Result part after that same predecessor waits for Done.
  val Fault = state.finished and state.fault
}
module derivationAdmission {
  import derivationAdmissionCase(resultNeedsDoneOn = true).* from "./derivationAdmission"
}
module derivationAdmissionMutant {
  import derivationAdmissionCase(resultNeedsDoneOn = false).* from "./derivationAdmission"
}
