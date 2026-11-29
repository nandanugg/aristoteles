module parentReturnsCase {
  const checkOrder: bool
  type Task = Parent | First | Second | Spare
  type Quote = FirstQuote | AlsoFirst | SecondQuote
  type Citation = Current | Ambiguous | Stale
  type Delivery = Complete | Short | Reversed
  type Refusal = AmbiguousSource | StaleSource | PausedExecutor | Incomplete | WrongOrder
  type Phase = Reviewing | Split | Done | Working(List[Quote])
  type Move = ParentBack | PartBack({ task: Task, quotes: List[Quote] })
  var state: { paused: bool, tasks: Task -> Phase, batch: List[Move], refused: Set[Refusal] }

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
    | PartBack(part) => tasks.set(part.task, Working(part.quotes))
  }
  action init = {
    nondet paused = Set(false, true).oneOf()
    state' = { paused: paused, tasks: opening, batch: [], refused: Set() }
  }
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
      state' = if (sources(SecondQuote, citation).size() > 1) { ...state, refused: state.refused.union(Set(AmbiguousSource)) }
        else if (sources(SecondQuote, citation).size() == 0) { ...state, refused: state.refused.union(Set(StaleSource)) }
        else if (state.paused) { ...state, refused: state.refused.union(Set(PausedExecutor)) }
        else if (supplied.length() != full.length()) { ...state, refused: state.refused.union(Set(Incomplete)) }
        else if (checkOrder and supplied != full) { ...state, refused: state.refused.union(Set(WrongOrder)) }
        else { ...state, batch: supplied, tasks: supplied.foldl(state.tasks, (tasks, event) => move(tasks, event)) } }
  }
  action step = any { back, state' = state }
  pure val expected = [ParentBack, PartBack({ task: First, quotes: [FirstQuote, AlsoFirst] }),
    PartBack({ task: Second, quotes: [SecondQuote] })]
  val Safety = if (state.batch == []) state.tasks == opening
    else not(state.paused) and state.batch == expected and state.tasks ==
      opening.set(Parent, Split).set(First, Working([FirstQuote, AlsoFirst])).set(Second, Working([SecondQuote]))
  val Success = state.batch == expected
  val Fault = state.batch == [] and Set(AmbiguousSource, StaleSource, Incomplete, WrongOrder).subseteq(state.refused)
}
module parentReturns { import parentReturnsCase(checkOrder = true).* from "./parentReturns" }
module parentReturnsMutant { import parentReturnsCase(checkOrder = false).* from "./parentReturns" }
