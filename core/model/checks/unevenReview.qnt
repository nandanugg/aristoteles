// A known break in unchanged lines stays in the result.
//
// A direct part's report is accepted whole. A known break on lines the work did not change
// is not a reason to drop the result: `checkChangedLines` keeps it as a break. Without the
// guard a `KnownChanged` report marks the task Unfinished and the break disappears from the
// result.
//
// Each task records the outcomes for its own tier is `unevenTier`; this check keeps
// `tierGuard` at its faithful value so its one mutant certifies only the changed-lines rule.
module unevenReviewCase {
  type Task = Whole | Direct | Handoff | Piece
  type Plan = WholeWork | Uneven
  type Criterion = Direction | Standard | Rule
  type Outcome = Holds | Breaks
  type Report = Complete | OmittedRule | NewBreak | KnownUnchanged | KnownChanged
  type Basis = Worked | Assembled(Task -> (Criterion -> Outcome))
  type Phase = Waiting | Ready(Basis) | Done({ basis: Basis, outcomes: Criterion -> Outcome }) | Unfinished
  type Refusal = Early | WrongTier
  const checkChangedLines: bool
  const tierGuard: bool
  var state: { plan: Plan, report: Report, tasks: Task -> Phase, refused: Set[Refusal] }

  pure def parts(plan: Plan): Task -> Set[Task] =
    if (plan == WholeWork) Map(Whole -> Set())
    else Map(Whole -> Set(Direct, Handoff), Direct -> Set(), Handoff -> Set(Piece), Piece -> Set())
  pure def tier(task: Task): Criterion = if (task == Whole) Direction else if (task == Piece) Rule else Standard
  pure def isDone(phase: Phase): bool = match phase { | Done(_) => true | _ => false }
  pure def evidence(phase: Phase): Criterion -> Outcome = match phase { | Done(result) => result.outcomes | _ => Map() }
  action init = {
    nondet plan = Set(WholeWork, Uneven).oneOf()
    nondet report = Set(Complete, OmittedRule, NewBreak, KnownUnchanged, KnownChanged).oneOf()
    state' = { plan: plan, report: report, tasks: parts(plan).keys().mapBy(_ => Waiting), refused: Set() }
  }
  action prepare = {
    nondet task = state.tasks.keys().oneOf()
    val children = parts(state.plan).get(task)
    val ready = children.forall(child => isDone(state.tasks.get(child)))
    val basis = if (children == Set()) Worked else Assembled(children.mapBy(child => evidence(state.tasks.get(child))))
    all { state.tasks.get(task) == Waiting,
      state' = if (ready) { ...state, tasks: state.tasks.set(task, Ready(basis)) }
        else { ...state, refused: state.refused.union(Set(Early)) } }
  }
  action review = {
    nondet task = state.tasks.keys().oneOf()
    nondet criterion = Set(Rule, Standard, Direction).oneOf()
    match state.tasks.get(task) {
      | Ready(basis) => {
          val direct = basis == Worked
          val requiredTier = if (criterion == Rule) Map() else Map(criterion -> Holds)
          val outcomes = if (not(direct) or state.report == OmittedRule) requiredTier
            else requiredTier.put(Rule, if (state.report == Complete) Holds else Breaks)
          val acceptedRule = state.report == Complete or state.report == KnownUnchanged or
            (state.report == KnownChanged and not(checkChangedLines))
          state' = if (tierGuard and criterion != tier(task)) { ...state, refused: state.refused.union(Set(WrongTier)) }
            else if (direct and not(acceptedRule))
              { ...state, tasks: state.tasks.set(task, Unfinished) }
            else { ...state, tasks: state.tasks.set(task, Done({ basis: basis, outcomes: outcomes })) }
        }
      | _ => all { false, state' = state }
    }
  }
  action step = any { prepare, review, state' = state }
  def validBasis(task: Task, basis: Basis): bool = match basis {
    | Worked => parts(state.plan).get(task) == Set()
    | Assembled(children) => children.keys() != Set() and children.keys() == parts(state.plan).get(task) and
      children.keys().forall(child => isDone(state.tasks.get(child)) and children.get(child) == evidence(state.tasks.get(child)))
  }
  pure def required(task: Task, basis: Basis): Set[Criterion] =
    if (basis == Worked) Set(tier(task), Rule) else Set(tier(task))
  val Safety = state.tasks.keys().forall(task => match state.tasks.get(task) {
    | Waiting => true
    | Unfinished => true
    | Ready(basis) => validBasis(task, basis)
    | Done(result) => validBasis(task, result.basis) and result.outcomes.keys() == required(task, result.basis) and
      result.outcomes.keys().forall(criterion =>
        result.outcomes.get(criterion) == (if (result.basis == Worked and criterion == Rule and
          state.report == KnownUnchanged) Breaks else Holds))
  })
  val Success = state.plan == Uneven and state.report == KnownUnchanged and isDone(state.tasks.get(Whole))
  val SegmentFault = state.plan == Uneven and state.tasks.get(Direct) == Unfinished
  val Fault = SegmentFault and state.report == KnownChanged
}
module unevenReview {
  import unevenReviewCase(checkChangedLines = true, tierGuard = true).* from "./unevenReview"
}
module unevenReviewMutant {
  import unevenReviewCase(checkChangedLines = false, tierGuard = true).* from "./unevenReview"
}
