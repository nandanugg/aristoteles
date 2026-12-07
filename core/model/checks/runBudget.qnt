// A run's budget has two dimensions, each Unlimited or a positive Limited limit. Only a
// session report while the run holds a task of that session charges it, and a report held by
// two runs splits its growth between them with no double count and no loss; a spent Working
// run asks its session to stop before it raises (P15); a spent run raises Budget by itself
// (even when wall time is what crossed while its parts are Sent, H2); the owner extends a
// limited dimension (an Unlimited dimension is refused) or takes the collected result as is.
// The mutant drops the guard that refuses a start on a spent run.
module runBudgetCase {
  const budgetGuard: bool
  const splitGuard: bool
  const stopGuard: bool
  const raiseGuard: bool

  type APhase = AWork | ARequested | ARaised | AExtended | ATaken
  type RunState = {
    aLimit: int, aMinutesUnlimited: bool, aSpent: int, aPhase: APhase, aAdded: bool, aStopped: bool,
    held: int, partA: bool, reported: int,
    bHeld: bool, splitReported: int, shareA: int, shareB: int,
    minutesCrossed: bool, minutesRaised: bool, otherEventsAfterMinutes: int,
    refusals: Set[int], overBudgetStart: bool, last: str,
  }
  var state: RunState
  pure val addedTokens = 10
  pure val reportDelta = 5

  pure def spentA(s: RunState): bool = s.aSpent >= s.aLimit

  action init = state' = {
    aLimit: 5, aMinutesUnlimited: true, aSpent: 0, aPhase: AWork, aAdded: false, aStopped: false,
    held: 0, partA: false, reported: 0,
    bHeld: false, splitReported: 0, shareA: 0, shareB: 0,
    minutesCrossed: false, minutesRaised: false, otherEventsAfterMinutes: 0,
    refusals: Set(), overBudgetStart: false, last: "Init",
  }

  // Part A starts on a run that is not spent.
  action startA = all {
    state.held == 0, not(state.partA), state.aPhase == AWork, not(spentA(state)), not(state.minutesCrossed),
    state' = { ...state, held: 1, last: "StartA" },
  }
  // A second run's part is held by the same session while A runs.
  action startB = all {
    state.held == 1, not(state.bHeld), state.aPhase == AWork,
    state' = { ...state, bHeld: true, last: "StartB" },
  }
  // One held run: the whole growth is charged to A. P15 asks the session to stop first.
  action reportHeld = all {
    state.held == 1, not(state.bHeld), state.splitReported == 0,
    state.aPhase == AWork, state.reported < 30,
    val nextSpent = state.aSpent + reportDelta
    val nextPhase = if (nextSpent >= state.aLimit) (if (stopGuard) ARequested else ARaised) else AWork
    state' = { ...state, reported: state.reported + reportDelta, aSpent: nextSpent,
      aPhase: nextPhase, last: "ReportHeld" },
  }
  // Two held runs: growth is split dynamically (delta/2 + delta%2, delta/2), never copied.
  action reportSplit = all {
    state.held == 1, state.bHeld, state.aPhase == AWork, state.reported < 30,
    val aGain = if (splitGuard) (reportDelta / 2 + reportDelta % 2) else reportDelta
    val bGain = if (splitGuard) (reportDelta / 2) else reportDelta
    val nextSpent = state.aSpent + aGain
    val nextPhase = if (nextSpent >= state.aLimit) (if (stopGuard) ARequested else ARaised) else AWork
    state' = { ...state, reported: state.reported + reportDelta,
      splitReported: state.splitReported + reportDelta,
      shareA: state.shareA + aGain, shareB: state.shareB + bGain,
      aSpent: nextSpent, aPhase: nextPhase, last: "ReportSplit" },
  }
  // A report while the session never held a task charges no run (H1).
  action reportNobody = all {
    state.held == 0, not(state.bHeld), state.aSpent == 0, state.splitReported == 0, state.reported == 0,
    state' = { ...state, reported: state.reported + reportDelta, last: "ReportNobody" },
  }
  // A's attempt finishes and its part is Done; the session is free again.
  action finishA = all {
    state.held == 1, not(state.partA), state.aPhase != ATaken,
    state' = { ...state, held: 0, partA: true, last: "FinishA" },
  }
  // B's part finishes too.
  action finishB = all {
    state.bHeld, state.aPhase != ATaken,
    state' = { ...state, bHeld: false, last: "FinishB" },
  }
  // The holding session confirms the requested stop: only now does the task raise (P15).
  action stopWorking = all {
    state.aPhase == ARequested,
    state' = { ...state, aPhase: ARaised, aStopped: true, last: "StopWorking" },
  }
  // The owner extends the token limit; the Unlimited minute dimension stays Unlimited.
  action addBudget = all {
    state.aPhase == ARaised, not(state.aAdded),
    state' = { ...state, aLimit: state.aLimit + addedTokens, aAdded: true, aPhase: AExtended,
      last: "AddBudget", aMinutesUnlimited: true },
  }
  // Adding to a dimension the run leaves Unlimited is refused.
  action addMinutes = all {
    state.aPhase == ARaised, state.aMinutesUnlimited, not(state.refusals.contains(7)),
    state' = { ...state, refusals: state.refusals.union(Set(7)), last: "RefusedUnlimited" },
  }
  action addStaff = all {
    state.aPhase == ARaised, not(state.refusals.contains(3)),
    state' = { ...state, refusals: state.refusals.union(Set(3)), last: "RefusedStaff" },
  }
  action addZero = all {
    state.aPhase == ARaised, not(state.refusals.contains(4)),
    state' = { ...state, refusals: state.refusals.union(Set(4)), last: "RefusedZero" },
  }
  action openZero = all {
    not(state.refusals.contains(5)),
    state' = { ...state, refusals: state.refusals.union(Set(5)), last: "RefusedOpenZero" },
  }
  // The owner takes the retained collection (A's Done result) as is.
  action takeAsIs = all {
    state.aPhase == ARaised, state.partA,
    state' = { ...state, aPhase: ATaken, last: "TakeAsIs" },
  }
  // With no Done part there is no collected result to take as is.
  action takeAsIsEmpty = all {
    state.aPhase == ARaised, not(state.partA), not(state.refusals.contains(6)),
    state' = { ...state, refusals: state.refusals.union(Set(6)), last: "RefusedTakeAsIs" },
  }
  // H2 + F3: wall time crossing and raising on the next event are separate moves; the
  // raise mutant weakens only `raiseGuard` (leaving the spent run unraised when another
  // run writes an event, never touching startSpent).
  action crossMinutes = all {
    state.held == 0, not(state.minutesCrossed), state.aPhase != ATaken,
    state' = { ...state, minutesCrossed: true, last: "CrossMinutes" },
  }
  action raiseMinutes = all {
    state.held == 0, state.minutesCrossed, not(state.minutesRaised),
    if (raiseGuard)
      state' = { ...state, minutesRaised: true, aPhase: ARaised, last: "RaiseMinutes" }
    else
      state' = { ...state, otherEventsAfterMinutes: state.otherEventsAfterMinutes + 1, last: "RaiseMinutes" },
  }
  // A start on a spent run: refused by budgetGuard, allowed by runBudgetMutant.
  action startSpent = all {
    spentA(state),
    state.aPhase != ATaken,
    any {
      all { budgetGuard, not(state.refusals.contains(2)),
        state' = { ...state, refusals: state.refusals.union(Set(2)), last: "RefusedStart" } },
      all { not(budgetGuard), not(state.overBudgetStart),
        state' = { ...state, overBudgetStart: true, last: "OverBudgetStart" } },
    },
  }
  action step = any {
    startA, startB, reportHeld, reportSplit, reportNobody, finishA, finishB, stopWorking, addBudget,
    addMinutes, addStaff, addZero, openZero, takeAsIs, takeAsIsEmpty, crossMinutes, raiseMinutes, startSpent,
    state' = state,
  }

  // A run is raised only after its requested stop, never straight from Working; an
  // Unlimited dimension never turns Limited; split growth is credited once (no double count);
  // crossed wall time never stalls; a start on a spent run never happens.
  val Safety = all {
    not(state.overBudgetStart),
    spentA(state) implies state.aPhase != AWork,
    state.aPhase == ARaised implies state.held == 0 or state.aStopped,
    state.shareA + state.shareB == state.splitReported,
    state.otherEventsAfterMinutes == 0,
    state.aMinutesUnlimited,
  }
  // The owner extended the run, the split credited both runs, the working stop was confirmed,
  // and no refusal happened.
  val Success = all {
    state.aAdded, state.aPhase == AExtended, state.refusals.size() == 0,
    state.splitReported > 0,
  }
  // Every refusal path was exercised.
  val Fault = Set(2, 3, 4, 5, 6, 7).subseteq(state.refusals)
}
module runBudget {
  import runBudgetCase(budgetGuard = true, splitGuard = true, stopGuard = true, raiseGuard = true).* from "./runBudget"
}
module runBudgetMutant {
  import runBudgetCase(budgetGuard = false, splitGuard = true, stopGuard = true, raiseGuard = true).* from "./runBudget"
}
module runBudgetSplitMutant {
  import runBudgetCase(budgetGuard = true, splitGuard = false, stopGuard = true, raiseGuard = true).* from "./runBudget"
}
module runBudgetStopMutant {
  import runBudgetCase(budgetGuard = true, splitGuard = true, stopGuard = false, raiseGuard = true).* from "./runBudget"
}
module runBudgetMinutesMutant {
  import runBudgetCase(budgetGuard = true, splitGuard = true, stopGuard = true, raiseGuard = false).* from "./runBudget"
}
