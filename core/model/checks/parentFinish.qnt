module parentFinishCase {
  const needsTerminal: bool
  type Scenario = AllDone | Mixed | AllDropped | Unresolved | Replacement
  type Position = FirstDone | SecondDone | EarlierFirst | NewFirstDone | NewSecondDone
  type Part = Open | Dropped | Done(Position)
  type Slot = First | Second | NewFirst | NewSecond
  type Ref = { task: Slot, doneIn: Position }
  type Parent = Split | Reviewing(List[Ref]) | ParentDone(List[Ref]) | ParentDropped
  type Request = Current | Stale | DroppedReference
  type Actor = Sender | Other
  type Judgment = Holds | Breaks
  type Dependency = Finish | Result
  type Refusal = BadCollection | BadDrop | BreakAtReview
  var state: { scenario: Scenario, parent: Parent, prior: Set[Slot], refused: Set[Refusal] }

  pure def parts(scenario: Scenario): List[Part] = match scenario {
    | AllDone => [Done(FirstDone), Done(SecondDone)]
    | Mixed => [Done(FirstDone), Dropped]
    | AllDropped => [Dropped, Dropped]
    | Unresolved => [Done(FirstDone), Open]
    | Replacement => [Done(NewFirstDone), Done(NewSecondDone)]
  }
  pure def terminal(parts: List[Part]): bool =
    parts.foldl(true, (ready, part) => ready and part != Open)
  pure def results(scenario: Scenario): List[Ref] = {
    val slots = if (scenario == Replacement) [NewFirst, NewSecond] else [First, Second]
    [0, 1].foldl([], (refs, index) => match parts(scenario)[index] {
      | Done(position) => refs.append({ task: slots[index], doneIn: position })
      | _ => refs
    })
  }
  pure def admits(part: Part, need: Dependency): bool = match part {
    | Done(_) => true
    | Dropped => need == Finish
    | Open => false
  }
  action init = {
    nondet scenario = Set(AllDone, Mixed, AllDropped, Unresolved).oneOf()
    state' = { scenario: scenario, parent: Split, prior: Set(), refused: Set() }
  }
  action replace = all {
    state.scenario == AllDropped, state.parent == Split,
    state' = { ...state, scenario: Replacement, prior: Set(First, Second) }
  }
  action collect = {
    nondet request = Set(Current, Stale, DroppedReference).oneOf()
    val current = results(state.scenario)
    val supplied = match request {
      | Current => current
      | Stale => [{ task: First, doneIn: EarlierFirst }]
      | DroppedReference => [{ task: Second, doneIn: SecondDone }]
    }
    all { state.parent == Split,
      state' = if ((terminal(parts(state.scenario)) or not(needsTerminal)) and supplied == current and
          current.length() > 0)
        { ...state, parent: Reviewing(supplied) }
      else { ...state, refused: state.refused.union(Set(BadCollection)) } }
  }
  action judge = match state.parent {
    | Reviewing(basis) => {
        nondet outcome = Set(Holds, Breaks).oneOf()
        state' = if (outcome == Holds) { ...state, parent: ParentDone(basis) }
          else { ...state, refused: state.refused.union(Set(BreakAtReview)) }
      }
    | _ => all { false, state' = state }
  }
  action drop = {
    nondet actor = Set(Sender, Other).oneOf()
    all { state.parent == Split,
      state' = if (actor == Sender and terminal(parts(state.scenario))) { ...state, parent: ParentDropped }
        else { ...state, refused: state.refused.union(Set(BadDrop)) } }
  }
  action step = any { replace, collect, judge, drop, state' = state }
  def valid(basis: List[Ref]): bool = terminal(parts(state.scenario)) and basis == results(state.scenario) and
    basis.length() > 0
  val Safety = all {
    admits(Dropped, Finish), not(admits(Dropped, Result)),
    (state.scenario == Replacement) == (state.prior == Set(First, Second)),
    match state.parent {
    | Split => true
    | Reviewing(basis) => valid(basis)
    | ParentDone(basis) => valid(basis)
    | ParentDropped => terminal(parts(state.scenario))
    }
  }
  val Success = state.scenario == Mixed and state.parent == ParentDone(results(Mixed))
  val Fault = state.scenario == Unresolved and Set(BadCollection, BadDrop).subseteq(state.refused)
  val AllDoneReviewed = state.scenario == AllDone and state.parent == ParentDone(results(AllDone))
  val AllDroppedBySender = state.scenario == AllDropped and state.parent == ParentDropped
  val ReplacedReviewed = state.scenario == Replacement and state.parent == ParentDone(results(Replacement))
  val MixedDroppedBySender = state.scenario == Mixed and state.parent == ParentDropped
  val ReviewBreak = state.refused.contains(BreakAtReview) and state.parent == Reviewing(results(state.scenario))
  val MixedRejectsBadBasis = state.scenario == Mixed and state.parent == Split and state.refused.contains(BadCollection)
}
module parentFinish { import parentFinishCase(needsTerminal = true).* from "./parentFinish" }
module parentFinishMutant { import parentFinishCase(needsTerminal = false).* from "./parentFinish" }
