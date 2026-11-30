// A later serial part returns when a fact its review checked no longer holds.
// One parent owns two serial parts: `Second` was built on `First`'s Done image and its
// review quoted a fact at line 2. When the earlier repair changes that line or its value,
// the later part returns with `Reuse { repaired, doneIn }`. An unrelated repair leaves the
// fact in place and the later result is reused. The guard is `checkFacts`; the mutant
// deletes it and reuses a result whose fact changed.
module serialReuseFactsCase {
  type Part = First | Second
  type Position = FirstDone | SecondDone | FirstRepaired | SecondReviewed
  type Reference = { task: Part, doneIn: Position }
  type Edge = Serial | Independent
  type Span = { first: int, last: int }
  type Fact = Within | Over
  type Repair = None | Unrelated | ChangedFact
  type ReturnReason = { repaired: Part, doneIn: Position }
  type Reason = | FactChanged
  type Decision = Reuse | ReviewAgain(Reason)
  type PartPhase = Working | Done(Position)
  type Parent = Split | Reused(List[Reference]) | Returned(ReturnReason)

  const checkFacts: bool
  pure val first: Reference = { task: First, doneIn: FirstDone }
  pure val second: Reference = { task: Second, doneIn: SecondDone }
  pure val repairedRef: Reference = { task: First, doneIn: FirstRepaired }
  pure val reviewedRef: Reference = { task: Second, doneIn: SecondReviewed }
  pure val returnReason: ReturnReason = { repaired: First, doneIn: FirstRepaired }
  pure val quoted: Span = { first: 2, last: 2 }

  pure def fact(repair: Repair): Fact = match repair { | ChangedFact => Over | _ => Within }
  pure def changed(repair: Repair): Span = match repair {
    | None => { first: 0, last: 0 } | Unrelated => { first: 3, last: 3 } | ChangedFact => quoted }
  pure def factsHold(repair: Repair): bool = fact(repair) == Within and changed(repair) != quoted
  pure def decide(repair: Repair): Decision =
    if (checkFacts and not(factsHold(repair))) ReviewAgain(FactChanged) else Reuse

  var state: { parts: Part -> PartPhase, parent: Parent, edge: Edge, repair: Repair }
  val returned: bool = match state.parent { | Returned(_) => true | _ => false }

  action init = { nondet edge = Set(Serial, Independent).oneOf()
    state' = { parts: Map(First -> Done(FirstDone), Second -> Done(SecondDone)),
      parent: Split, edge: edge, repair: None } }
  action back = all { state.parent == Split, state.parts.get(First) == Done(FirstDone),
    state' = { ...state, parts: state.parts.set(First, Working) } }
  action repair = { nondet repair = Set(Unrelated, ChangedFact).oneOf()
    all { state.parts.get(First) == Working,
      state' = { ...state, parts: state.parts.set(First, Done(FirstRepaired)), repair: repair } } }
  action collect = all { state.parent == Split, state.parts.get(First) == Done(FirstDone),
    state.parts.get(Second) == Done(SecondDone), state' = { ...state, parent: Reused([first, second]) } }
  action reuse = { val decision = if (state.edge == Independent) Reuse else decide(state.repair)
    all { state.parent == Split, state.parts.get(First) == Done(FirstRepaired),
      state.parts.get(Second) == Done(SecondDone),
      state' = if (decision == Reuse) { ...state, parent: Reused([repairedRef, second]) }
        else { ...state, parent: Returned(returnReason) } } }
  action review = all { returned,
    state' = { ...state, parent: Split, parts: state.parts.set(Second, Done(SecondReviewed)) } }
  action again = all { state.parent == Split, state.parts.get(First) == Done(FirstRepaired),
    state.parts.get(Second) == Done(SecondReviewed), state' = { ...state, parent: Reused([repairedRef, reviewedRef]) } }
  action step = any { back, repair, collect, reuse, review, again, state' = state }

  val Safety = match state.parent {
    | Split => true
    | Returned(reason) => reason == returnReason and state.edge == Serial and not(factsHold(state.repair))
    | Reused(references) =>
        (references == [first, second] and state.parts.get(First) == Done(FirstDone)) or
        (references == [repairedRef, second] and state.parts.get(First) == Done(FirstRepaired) and
          (state.edge == Independent or factsHold(state.repair))) or
        (references == [repairedRef, reviewedRef] and state.parts.get(Second) == Done(SecondReviewed))
  }
  // An unrelated repair leaves the checked fact in place: reuse.
  val Success = state.parent == Reused([repairedRef, second]) and state.edge == Serial and state.repair == Unrelated
  // The repair rewrote the quoted line or its value: the later part returns.
  val Fault = returned and state.repair == ChangedFact
}
module serialReuseFacts { import serialReuseFactsCase(checkFacts = true).* from "./serialReuseFacts" }
module serialReuseFactsMutant { import serialReuseFactsCase(checkFacts = false).* from "./serialReuseFacts" }
