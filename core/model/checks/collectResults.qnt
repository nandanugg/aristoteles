module collectResultsCase {
  type Part = First | Second
  type Report = Before | Other | After
  type Position = FirstReport | FirstDone | SecondDone | RepairedDone
  type Reference = { task: Part, doneIn: Position }
  type Outcome = Holds | Breaks
  type Material = { artifact: Report, outcome: Outcome }
  type Entry = Reported(Part) | Completed({ task: Part, material: Material })
  type PartPhase = Working | Done(Reference)
  type Parent = Split | Reviewing(List[Reference])
  type Resolution = Missing | Found(Material)
  type Refusal = Unresolved | Stale
  const checkCurrent: bool
  var state: { parts: Part -> PartPhase, journal: Position -> Entry, parent: Parent,
    earlier: List[Reference], refused: Set[Refusal] }

  pure val first = { task: First, doneIn: FirstDone }
  pure val second = { task: Second, doneIn: SecondDone }
  pure val repaired = { task: First, doneIn: RepairedDone }
  pure val oldMaterial = { artifact: Before, outcome: Breaks }
  pure val repairedMaterial = { artifact: After, outcome: Holds }
  pure val initial = Map(FirstReport -> Reported(First), FirstDone -> Completed({ task: First, material: oldMaterial }),
    SecondDone -> Completed({ task: Second, material: { artifact: Other, outcome: Holds } }))
  action init = state' = { parts: Map(First -> Done(first), Second -> Done(second)),
    journal: initial, parent: Split, earlier: [], refused: Set() }

  pure def resolve(journal: Position -> Entry, reference: Reference): Resolution = {
    if (not(journal.keys().contains(reference.doneIn))) Missing
    else {
      match journal.get(reference.doneIn) {
        | Reported(_) => Missing
        | Completed(entry) => if (entry.task == reference.task) Found(entry.material) else Missing
      }
    }
  }
  def current(references: List[Reference]): bool =
    references[0].task == First and references[1].task == Second and
      state.parts.get(First) == Done(references[0]) and state.parts.get(Second) == Done(references[1])
  action collect = {
    nondet input = Set(first, repaired, { ...first, task: Second }, { ...first, doneIn: FirstReport }).oneOf()
    val references = [input, second]
    all { state.parent == Split,
      state' = if (resolve(state.journal, input) == Missing)
          { ...state, refused: state.refused.union(Set(Unresolved)) }
        else if (checkCurrent and not(current(references)))
          { ...state, refused: state.refused.union(Set(Stale)) }
        else { ...state, parent: Reviewing(references) } }
  }
  action back = all {
    state.parent == Reviewing([first, second]), state.earlier == [],
    state' = { ...state, earlier: [first, second], parent: Split, parts: state.parts.set(First, Working) }
  }
  action repair = all {
    state.parts.get(First) == Working,
    state' = { ...state, parts: state.parts.set(First, Done(repaired)),
      journal: state.journal.put(RepairedDone, Completed({ task: First, material: repairedMaterial })) }
  }
  action step = any { collect, back, repair, state' = state }
  val Safety = all {
    resolve(state.journal, { ...first, task: Second }) == Missing,
    resolve(state.journal, { ...first, doneIn: FirstReport }) == Missing,
    state.earlier == [] or (state.earlier == [first, second] and
      resolve(state.journal, state.earlier[0]) == Found(oldMaterial)),
    match state.parent {
      | Split => true
      | Reviewing(references) => current(references) and
          references.foldl(true, (ok, ref) => ok and resolve(state.journal, ref) != Missing)
    }
  }
  val Success = state.parent == Reviewing([repaired, second]) and state.earlier == [first, second] and
    resolve(state.journal, repaired) == Found(repairedMaterial)
  val Fault = state.parts.get(First) == Done(repaired) and state.parent == Split and
    Set(Unresolved, Stale).subseteq(state.refused)
}
module collectResults { import collectResultsCase(checkCurrent = true).* from "./collectResults" }
module collectResultsMutant { import collectResultsCase(checkCurrent = false).* from "./collectResults" }
