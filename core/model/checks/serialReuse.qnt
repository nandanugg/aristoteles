// Serial reuse after an earlier part repairs.
//
// One parent owns two serial parts. `Second` declares `dependsOn: [First]`, so its
// reviewed change was made on `First`'s Done result. A parent review later returns
// `First`; its repair lands at a new Done position while `Second` stays Done. The
// parent collects the current exact Done references. It reuses `Second`'s reviewed
// change only when that change still applies to the repaired image and the fact its
// review checked still holds. Otherwise it returns `Second` for a fresh review.
//
// The journal facts the decision uses are all present in the model:
//   * the serial edge                     `Edge`         / `Part.dependency.dependsOn`
//   * the exact Done positions            `Position`     / `PartResult.doneIn`
//   * the changed line ranges of a result `Image.changed`/ `WholeFile.changed`
//   * the quoted lines of a checked fact  `quoted`       / `TaskQuote.lines` in a Done outcome
//
// `checkApplies` and `checkFacts` are the two guards. Removing either one is the
// mutant: the parent then reuses a later result whose change no longer applies or
// whose checked fact changed.
module serialReuseCase {
  type Part = First | Second
  type Position = FirstDone | SecondDone | FirstRepaired | SecondReviewed
  type Reference = { task: Part, doneIn: Position }
  type Edge = Serial | Independent
  type Span = { first: int, last: int }
  type Text = Base | Later | Repaired
  type Fact = Within | Over
  type Context = Original | Updated
  // One whole-file image: the line the later part rewrote, the line the later
  // review quoted, unrelated context, and the ranges the result claims to change.
  type Image = { edit: Text, fact: Fact, context: Context, changed: List[Span] }
  type Repair = None | Unrelated | SameLine | ChangedFact
  type Reason = DoesNotApply | FactChanged
  type Decision = Reuse | ReviewAgain(Reason)
  type PartPhase = Working | Done(Position)
  type Parent = Split | Reused(List[Reference]) | Returned(Part)

  const checkApplies: bool
  const checkFacts: bool

  pure val first: Reference = { task: First, doneIn: FirstDone }
  pure val second: Reference = { task: Second, doneIn: SecondDone }
  pure val repairedRef: Reference = { task: First, doneIn: FirstRepaired }
  pure val reviewedRef: Reference = { task: Second, doneIn: SecondReviewed }

  pure val firstDone: Image = { edit: Base, fact: Within, context: Original,
    changed: [{ first: 1, last: 1 }] }
  // The later reviewed change rewrote line 1 and checked a fact quoted at line 2.
  pure val secondDone: Image = { edit: Later, fact: Within, context: Original,
    changed: [{ first: 1, last: 1 }] }
  pure val quoted: Span = { first: 2, last: 2 }

  pure def repaired(repair: Repair): Image = match repair {
    | None => firstDone
    | Unrelated => { ...firstDone, context: Updated, changed: [{ first: 3, last: 3 }] }
    | SameLine => { ...firstDone, edit: Repaired }
    | ChangedFact => { ...firstDone, fact: Over, changed: [quoted] }
  }
  pure def overlaps(left: List[Span], right: List[Span]): bool =
    left.foldl(false, (found, a) =>
      found or right.foldl(false, (hit, b) => hit or (a.first <= b.last and b.first <= a.last)))
  pure def covered(span: Span, changed: List[Span]): bool =
    changed.foldl(false, (hit, lines) => hit or (lines.first <= span.last and span.first <= lines.last))
  // The later edit still applies when the repair left the lines it rewrote alone.
  pure def applies(base: Image): bool = not(overlaps(secondDone.changed, base.changed))
  // The reviewed fact still holds when its quoted lines and its value are unchanged.
  pure def factsHold(base: Image): bool =
    base.fact == secondDone.fact and not(covered(quoted, base.changed))
  pure def decide(base: Image): Decision =
    if (checkApplies and not(applies(base))) ReviewAgain(DoesNotApply)
    else if (checkFacts and not(factsHold(base))) ReviewAgain(FactChanged)
    else Reuse
  // Reassemble from the repaired result and the later task's reviewed change.
  pure def reassembled(base: Image): Image = { ...base, edit: secondDone.edit }

  var state: {
    parts: Part -> PartPhase,
    parent: Parent,
    edge: Edge,
    repair: Repair,
    decisions: Set[Decision],
  }

  action init = {
    nondet edge = Set(Serial, Independent).oneOf()
    state' = {
      parts: Map(First -> Done(FirstDone), Second -> Done(SecondDone)),
      parent: Split, edge: edge, repair: None, decisions: Set(),
    }
  }
  // A parent review returns the earlier part.
  action back = all {
    state.parent == Split, state.parts.get(First) == Done(FirstDone),
    state' = { ...state, parts: state.parts.set(First, Working) }
  }
  // The earlier part repairs and lands at a new Done position. The later part stays Done.
  action repair = {
    nondet repair = Set(Unrelated, SameLine, ChangedFact).oneOf()
    all { state.parts.get(First) == Working,
      state' = { ...state, parts: state.parts.set(First, Done(FirstRepaired)), repair: repair } }
  }
  // Ordinary serial collection: no repair, so both reviewed results are current.
  action collect = all {
    state.parent == Split,
    state.parts.get(First) == Done(FirstDone),
    state.parts.get(Second) == Done(SecondDone),
    state' = { ...state, parent: Reused([first, second]),
      decisions: state.decisions.union(Set(Reuse)) }
  }
  // The earlier part repaired after the later part reached Done. Reuse needs both checks
  // unless the later part never depended on the earlier result.
  action reuse = {
    val decision = if (state.edge == Independent) Reuse else decide(repaired(state.repair))
    all {
      state.parent == Split,
      state.parts.get(First) == Done(FirstRepaired),
      state.parts.get(Second) == Done(SecondDone),
      state' = if (decision == Reuse)
        { ...state, parent: Reused([repairedRef, second]),
          decisions: state.decisions.union(Set(decision)) }
      else { ...state, parent: Returned(Second),
        decisions: state.decisions.union(Set(decision)) }
    }
  }
  // The later part is reviewed again; its fresh Done is newer than the repair.
  action review = all {
    state.parent == Returned(Second),
    state' = { ...state, parent: Split, parts: state.parts.set(Second, Done(SecondReviewed)) }
  }
  action again = all {
    state.parent == Split,
    state.parts.get(First) == Done(FirstRepaired),
    state.parts.get(Second) == Done(SecondReviewed),
    state' = { ...state, parent: Reused([repairedRef, reviewedRef]),
      decisions: state.decisions.union(Set(Reuse)) }
  }
  action step = any { back, repair, collect, reuse, review, again, state' = state }

  val Safety = match state.parent {
    | Split => true
    | Returned(part) => part == Second and state.parts.get(First) == Done(FirstRepaired) and
        state.edge == Serial and
        (not(applies(repaired(state.repair))) or not(factsHold(repaired(state.repair))))
    | Reused(references) =>
        (references == [first, second] and state.parts.get(First) == Done(FirstDone)) or
        (references == [repairedRef, second] and state.parts.get(First) == Done(FirstRepaired) and
          (state.edge == Independent or
            (applies(repaired(state.repair)) and factsHold(repaired(state.repair))))) or
        (references == [repairedRef, reviewedRef] and
          state.parts.get(Second) == Done(SecondReviewed))
  }
  // The parent never assembles the superseded earlier Done reference after a repair.
  val CurrentBasis = match state.parent {
    | Reused(references) => state.parts.get(First) == Done(FirstDone) or
        references == [repairedRef, second] or references == [repairedRef, reviewedRef]
    | _ => true
  }

  // The later change still applies and its checked fact still holds: reuse, no new review.
  // The reassembled image keeps the repaired context and the later edit.
  val Success = state.parent == Reused([repairedRef, second]) and state.edge == Serial and
    state.repair == Unrelated and
    reassembled(repaired(Unrelated)).edit == Later and
    reassembled(repaired(Unrelated)).context == Updated and
    reassembled(repaired(Unrelated)).fact == Within
  // The checked fact changed: the later part is reviewed again.
  val Fault = state.parent == Returned(Second) and state.repair == ChangedFact
  // The change no longer applies: the later part is reviewed again.
  val ChangeReturns = state.parent == Returned(Second) and state.repair == SameLine
  // No repair yet: ordinary serial collection needs no check.
  val FreshSerial = state.parent == Reused([first, second]) and state.repair == None
  // The later part never depended on the earlier result, so the repair cannot invalidate it.
  val IndependentReuse = state.parent == Reused([repairedRef, second]) and
    state.edge == Independent and state.repair != None
  // After the fresh review the parent collects the newer later Done.
  val ReviewedAgain = state.parent == Reused([repairedRef, reviewedRef])
}

module serialReuse { import serialReuseCase(checkApplies = true, checkFacts = true).* from "./serialReuse" }
module serialReuseMutant { import serialReuseCase(checkApplies = true, checkFacts = false).* from "./serialReuse" }
module serialReuseMutantApply { import serialReuseCase(checkApplies = false, checkFacts = true).* from "./serialReuse" }
