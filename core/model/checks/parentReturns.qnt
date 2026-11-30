// A parent break returns every cited part once, in partition order.
//
// One parent review cites three findings: one for `Second` and two for `First`. Each
// finding resolves to exactly one current direct part; the batch has one `PartBack` per
// cited part in partition order. An ambiguous or stale citation, a missing part return or
// a wrong order refuses the whole batch, so no part is silently skipped.
//
// `checkSources` is the one guard: it holds the whole batch to one current source per cited
// part, every part present, and partition order. Without it the ambiguous, stale, short or
// reordered batch is applied as supplied, leaving a part unreturned or returned twice.
module parentReturnsCase {
  const checkSources: bool
  type Task = Parent | First | Second | Spare
  type Quote = FirstQuote | AlsoFirst | SecondQuote
  type Citation = Current | Ambiguous | Stale
  type Delivery = Complete | Short | Reversed
  type Refusal = AmbiguousSource | StaleSource | Incomplete | WrongOrder
  type Phase = Reviewing | Split | Done | Sent(List[Quote])
  type Move = ParentBack | PartBack({ task: Task, quotes: List[Quote] })
  var state: { tasks: Task -> Phase, batch: List[Move], refused: Set[Refusal] }

  pure val opening = Map(Parent -> Reviewing, First -> Done, Second -> Done, Spare -> Done)
  pure val partition = [First, Second, Spare]
  pure def sources(quote: Quote, citation: Citation): Set[Task] = match quote {
    | FirstQuote => Set(First)
    | AlsoFirst => Set(First)
    | SecondQuote => match citation {
      | Current => Set(Second)
      | Ambiguous => Set(First, Second)
      | Stale => Set()
    }
  }
  pure def move(tasks: Task -> Phase, event: Move): Task -> Phase = match event {
    | ParentBack => tasks.set(Parent, Split)
    | PartBack(part) => tasks.set(part.task, Sent(part.quotes))
  }
  action init = { state' = { tasks: opening, batch: [], refused: Set() } }
  action back = {
    nondet citation = Set(Current, Ambiguous, Stale).oneOf()
    nondet delivery = Set(Complete, Short, Reversed).oneOf()
    // Review order differs from partition order, with two findings for the first part.
    pure val findings = [SecondQuote, FirstQuote, AlsoFirst]
    val full = partition.foldl([ParentBack], (batch, task) => {
      val quotes = findings.foldl([], (owned, quote) => if (sources(quote, citation) == Set(task)) owned.append(quote) else owned)
      if (quotes.length() == 0) batch else batch.append(PartBack({ task: task, quotes: quotes }))
    })
    val supplied = match delivery {
      | Complete => full
      | Short => if (full.length() == 3) [full[0], full[1]] else full
      | Reversed => if (full.length() == 3) [full[0], full[2], full[1]] else full
    }
    all { state.tasks.get(Parent) == Reviewing,
      state' = if (checkSources and sources(SecondQuote, citation).size() > 1) { ...state, refused: state.refused.union(Set(AmbiguousSource)) }
        else if (checkSources and sources(SecondQuote, citation).size() == 0) { ...state, refused: state.refused.union(Set(StaleSource)) }
        else if (checkSources and supplied.length() != full.length()) { ...state, refused: state.refused.union(Set(Incomplete)) }
        else if (checkSources and supplied != full) { ...state, refused: state.refused.union(Set(WrongOrder)) }
        else { ...state, batch: supplied, tasks: supplied.foldl(state.tasks, (tasks, event) => move(tasks, event)) } }
  }
  action step = any { back, state' = state }
  pure val expected = [ParentBack, PartBack({ task: First, quotes: [FirstQuote, AlsoFirst] }),
    PartBack({ task: Second, quotes: [SecondQuote] })]
  val Safety = if (state.batch == []) state.tasks == opening
    else state.batch == expected and state.tasks ==
      opening.set(Parent, Split).set(First, Sent([FirstQuote, AlsoFirst])).set(Second, Sent([SecondQuote]))
  val Success = state.batch == expected
  val Fault = state.batch == [] and Set(AmbiguousSource, StaleSource, Incomplete, WrongOrder).subseteq(state.refused)
}
module parentReturns { import parentReturnsCase(checkSources = true).* from "./parentReturns" }
module parentReturnsMutant { import parentReturnsCase(checkSources = false).* from "./parentReturns" }
