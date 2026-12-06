// A run's budget has two dimensions, each Unlimited or a positive Limited limit. Only a
// session report while the run holds a task of that session charges it; a spent run raises
// Budget by itself; the owner extends it (an Unlimited dimension stays Unlimited) or takes
// the collected result as is. The mutant drops the guard that refuses a start on a spent run.
module runBudgetCase {
  const budgetGuard: bool
  const ownerOnly: bool

  type RunState = {
    aLimit: int, aMinutesUnlimited: bool, aSpent: int, aRaised: bool, aAdded: bool, aTaken: bool,
    bSpent: int, bRaised: bool,
    held: int, partA: bool, reported: int,
    refusals: Set[int], overBudgetStart: bool, last: str,
  }
  var state: RunState
  pure val addedTokens = 10

  pure def spentA(s: RunState): bool = s.aSpent >= s.aLimit

  action init = state' = {
    aLimit: 10, aMinutesUnlimited: true, aSpent: 0, aRaised: false, aAdded: false, aTaken: false,
    bSpent: 0, bRaised: false,
    held: 0, partA: false, reported: 0,
    refusals: Set(), overBudgetStart: false, last: "Init",
  }

  // Part A starts on a run that is not spent.
  action startA = all {
    state.held == 0, not(state.partA), not(state.aRaised), not(state.aTaken), not(spentA(state)),
    state' = { ...state, held: 1, last: "StartA" },
  }
  // A's attempt finishes and its part is Done; the session is free again.
  action finishA = all {
    state.held == 1, not(state.aRaised), not(state.aTaken),
    state' = { ...state, held: 0, partA: true, last: "FinishA" },
  }
  // Part B starts after A is Done and holds the session.
  action startB = all {
    state.held == 0, state.partA, not(state.aRaised), not(state.aTaken),
    state' = { ...state, held: 2, last: "StartB" },
  }
  // The session reports its measured total while the run holds its task: the run is charged
  // and a spent run raises Budget in the same step.
  action reportHeld = all {
    state.held != 0, not(state.aTaken), state.reported < 30,
    state' = { ...state, reported: state.reported + 5, aSpent: state.aSpent + 5,
      aRaised: state.aSpent + 5 >= state.aLimit, last: "ReportHeld" },
  }
  // A report while no task is held charges no run (H1).
  action reportNobody = all {
    state.held == 0, not(state.aTaken), state.reported < 30,
    state' = { ...state, reported: state.reported + 5, last: "ReportNobody" },
  }
  // The second run's token dimension is Unlimited: a huge report never raises it.
  action reportB = all {
    state.bSpent == 0,
    state' = { ...state, bSpent: state.bSpent + 100, bRaised: false, last: "ReportB" },
  }
  // The owner extends the token limit; the Unlimited minute dimension stays Unlimited.
  action addBudget = all {
    state.aRaised, not(state.aAdded), not(state.aTaken),
    state' = { ...state, aLimit: state.aLimit + addedTokens, aAdded: true, last: "AddBudget",
      aRaised: state.aSpent >= state.aLimit + addedTokens, aMinutesUnlimited: true },
  }
  action addStaff = all {
    state.aRaised, not(state.refusals.contains(3)),
    state' = { ...state, refusals: state.refusals.union(Set(3)), last: "RefusedStaff" },
  }
  action addZero = all {
    state.aRaised, not(state.refusals.contains(4)),
    state' = { ...state, refusals: state.refusals.union(Set(4)), last: "RefusedZero" },
  }
  action openZero = all {
    not(state.refusals.contains(5)),
    state' = { ...state, refusals: state.refusals.union(Set(5)), last: "RefusedOpenZero" },
  }
  // The owner takes the retained collection (A's Done result) as is.
  action takeAsIs = all {
    state.aRaised, state.partA, not(state.aTaken),
    state' = { ...state, aRaised: false, aTaken: true, last: "TakeAsIs" },
  }
  // With no Done part there is no collected result to take as is.
  action takeAsIsEmpty = all {
    state.aRaised, not(state.partA), not(state.refusals.contains(6)),
    state' = { ...state, refusals: state.refusals.union(Set(6)), last: "RefusedTakeAsIs" },
  }
  // A start on a spent run: refused by the guard, allowed by the mutant.
  action startSpent = all {
    state.aRaised,
    any {
      all { budgetGuard, not(state.refusals.contains(2)),
        state' = { ...state, refusals: state.refusals.union(Set(2)), last: "RefusedStart" } },
      all { not(budgetGuard), not(state.overBudgetStart),
        state' = { ...state, overBudgetStart: true, last: "OverBudgetStart" } },
    },
  }
  action step = any {
    startA, finishA, startB, reportHeld, reportNobody, reportB, addBudget,
    addStaff, addZero, openZero, takeAsIs, takeAsIsEmpty, startSpent,
    state' = state,
  }

  // A run is raised exactly while it is spent, unless the owner took the result; an Unlimited
  // dimension never raises; only the owner adds.
  val Safety = all {
    not(state.overBudgetStart),
    if (state.aTaken) not(state.aRaised) else state.aRaised == spentA(state),
    state.aMinutesUnlimited,
    not(state.bRaised),
  }
  // The owner extended the run after a part was Done, and no refusal happened.
  val Success = all {
    state.aAdded, state.partA, not(state.aRaised), state.refusals.size() == 0,
  }
  // Every refusal path was exercised.
  val Fault = Set(2, 3, 4, 5, 6).subseteq(state.refusals)
}
module runBudget {
  import runBudgetCase(budgetGuard = true, ownerOnly = true).* from "./runBudget"
}
module runBudgetMutant {
  import runBudgetCase(budgetGuard = false, ownerOnly = true).* from "./runBudget"
}
