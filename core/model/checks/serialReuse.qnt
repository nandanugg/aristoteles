// A later serial part returns when its reviewed change no longer applies.
// One parent owns two serial parts: `Second` was built on `First`'s Done image. After
// `First` repairs, the parent returns `Second` with `Reuse { repaired, doneIn }` only
// when the repair overlaps the lines `Second` rewrote. The guard is `checkApplies`; the
// mutant deletes it and reuses an edit the repair replaced.
module serialReuseCase {
  type Part = First | Second
  type Position = FirstDone | SecondDone | FirstRepaired | SecondReviewed
  type Reference = { task: Part, doneIn: Position }
  type Edge = Serial | Independent
  type Repair = None | Unrelated | SameLine
  type ReturnReason = { repaired: Part, doneIn: Position }
  type Reason = | DoesNotApply
  type Decision = Reuse | ReviewAgain(Reason)
  type PartPhase = Working | Done(Position)
  type Parent = Split | Reused(List[Reference]) | Returned(ReturnReason)

  const checkApplies: bool
  pure val first: Reference = { task: First, doneIn: FirstDone }
  pure val second: Reference = { task: Second, doneIn: SecondDone }
  pure val repairedRef: Reference = { task: First, doneIn: FirstRepaired }
  pure val reviewedRef: Reference = { task: Second, doneIn: SecondReviewed }
  pure val returnReason: ReturnReason = { repaired: First, doneIn: FirstRepaired }

  pure def applies(repair: Repair): bool = repair != SameLine
  pure def decide(repair: Repair): Decision =
    if (checkApplies and not(applies(repair))) ReviewAgain(DoesNotApply) else Reuse

  var state: { parts: Part -> PartPhase, parent: Parent, edge: Edge, repair: Repair }
  val returned: bool = match state.parent { | Returned(_) => true | _ => false }

  action init = { nondet edge = Set(Serial, Independent).oneOf()
    state' = { parts: Map(First -> Done(FirstDone), Second -> Done(SecondDone)),
      parent: Split, edge: edge, repair: None } }
  // A parent review returns the earlier part; it repairs at a new Done position.
  action back = all { state.parent == Split, state.parts.get(First) == Done(FirstDone),
    state' = { ...state, parts: state.parts.set(First, Working) } }
  action repair = { nondet repair = Set(Unrelated, SameLine).oneOf()
    all { state.parts.get(First) == Working,
      state' = { ...state, parts: state.parts.set(First, Done(FirstRepaired)), repair: repair } } }
  // Ordinary serial collection: no repair, so both reviewed results are current.
  action collect = all { state.parent == Split, state.parts.get(First) == Done(FirstDone),
    state.parts.get(Second) == Done(SecondDone), state' = { ...state, parent: Reused([first, second]) } }
  // The earlier part repaired after the later part reached Done.
  action reuse = { val decision = if (state.edge == Independent) Reuse else decide(state.repair)
    all { state.parent == Split, state.parts.get(First) == Done(FirstRepaired),
      state.parts.get(Second) == Done(SecondDone),
      state' = if (decision == Reuse) { ...state, parent: Reused([repairedRef, second]) }
        else { ...state, parent: Returned(returnReason) } } }
  // The later part is reviewed again at a Done position newer than the repair.
  action review = all { returned,
    state' = { ...state, parent: Split, parts: state.parts.set(Second, Done(SecondReviewed)) } }
  action again = all { state.parent == Split, state.parts.get(First) == Done(FirstRepaired),
    state.parts.get(Second) == Done(SecondReviewed), state' = { ...state, parent: Reused([repairedRef, reviewedRef]) } }
  action step = any { back, repair, collect, reuse, review, again, state' = state }

  val Safety = match state.parent {
    | Split => true
    | Returned(reason) => reason == returnReason and state.edge == Serial and not(applies(state.repair))
    | Reused(references) =>
        (references == [first, second] and state.parts.get(First) == Done(FirstDone)) or
        (references == [repairedRef, second] and state.parts.get(First) == Done(FirstRepaired) and
          (state.edge == Independent or applies(state.repair))) or
        (references == [repairedRef, reviewedRef] and state.parts.get(Second) == Done(SecondReviewed))
  }
  // An unrelated repair leaves the later change in place: reuse, no new review.
  val Success = state.parent == Reused([repairedRef, second]) and state.edge == Serial and state.repair == Unrelated
  // A repair on the later line returns the later part with its own reason.
  val Fault = returned and state.repair == SameLine
}
module serialReuse { import serialReuseCase(checkApplies = true).* from "./serialReuse" }
module serialReuseMutant { import serialReuseCase(checkApplies = false).* from "./serialReuse" }
