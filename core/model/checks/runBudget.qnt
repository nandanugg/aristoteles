// A run has one concurrency slot and a budget of tokens and wall minutes. An item spends
// both when it starts; a spent budget refuses a start until the owner raises Budget and
// adds to it. The three flags are the mechanism: the mutant ignores the budget guard.
//
// Registered check (concurrency, timing, human intervention).
module runBudgetCase {
  const budgetGuard: bool
  const concurrencyGuard: bool
  const ownerOnly: bool
  type Phase = Queued | Running | Done
  type Actor = Owner | Staff
  pure val concurrency = 1
  pure val startTokens = 5
  pure val startMinutes = 5
  pure val addedTokens = 5
  pure val addedMinutes = 5
  type RunState = {
    first: Phase, second: Phase, limitTokens: int, limitMinutes: int,
    spentTokens: int, spentMinutes: int, raised: bool, ownerAdded: bool, staffAdded: bool,
    overBudgetStart: bool, refusals: Set[int],
  }
  var state: RunState
  pure def active(s: RunState): int =
    (if (s.first == Running) 1 else 0) + (if (s.second == Running) 1 else 0)
  pure def spent(s: RunState): bool =
    s.spentTokens >= s.limitTokens or s.spentMinutes >= s.limitMinutes
  action init = state' = {
    first: Queued, second: Queued, limitTokens: startTokens, limitMinutes: startMinutes,
    spentTokens: 0, spentMinutes: 0, raised: false, ownerAdded: false, staffAdded: false,
    overBudgetStart: false, refusals: Set(),
  }
  action startFirst = all {
    state.first == Queued, state.second == Queued,
    state' = { ...state, first: Running,
      spentTokens: state.spentTokens + startTokens, spentMinutes: state.spentMinutes + startMinutes },
  }
  action finishFirst = all {
    state.first == Running, state' = { ...state, first: Done, raised: spent(state) },
  }
  action startSecond = all {
    state.second == Queued,
    any {
      // 1: over-concurrency pickup
      all { concurrencyGuard and active(state) >= concurrency,
        state' = { ...state, refusals: state.refusals.union(Set(1)) } },
      // 2: over-budget start
      all { not(concurrencyGuard and active(state) >= concurrency) and budgetGuard and spent(state),
        state' = { ...state, refusals: state.refusals.union(Set(2)) } },
      // the real start, which spends both kinds of budget
      all { not(concurrencyGuard and active(state) >= concurrency) and not(budgetGuard and spent(state)),
        state' = { ...state, second: Running,
          spentTokens: state.spentTokens + startTokens, spentMinutes: state.spentMinutes + startMinutes,
          overBudgetStart: state.overBudgetStart or spent(state) } },
    },
  }
  action finishSecond = all {
    state.second == Running, state' = { ...state, second: Done },
  }
  action addBudget = {
    nondet actor = Set(Owner, Staff).oneOf()
    all {
      state.raised,
      any {
        // 3: a non-owner adding to the run
        all { ownerOnly and actor == Staff,
          state' = { ...state, refusals: state.refusals.union(Set(3)) } },
        all { not(ownerOnly and actor == Staff),
          state' = { ...state, raised: false,
            limitTokens: state.limitTokens + addedTokens, limitMinutes: state.limitMinutes + addedMinutes,
            ownerAdded: state.ownerAdded or actor == Owner, staffAdded: state.staffAdded or actor == Staff } },
      },
    }
  }
  action step = any { startFirst, finishFirst, startSecond, finishSecond, addBudget }
  // One slot, no start after a spent budget, and only the owner adds.
  val Safety = active(state) <= concurrency and not(state.overBudgetStart) and not(state.staffAdded)
  // The whole run: both items done after the owner extended the spent budget, no refusal.
  val Success = state.first == Done and state.second == Done and state.ownerAdded and
    state.refusals.size() == 0
  // Every refusal was exercised, and the owner's extension still let item 2 finish.
  val Fault = state.refusals.contains(1) and state.refusals.contains(2) and
    state.refusals.contains(3) and state.second == Done and state.ownerAdded
}
module runBudget {
  import runBudgetCase(budgetGuard = true, concurrencyGuard = true, ownerOnly = true).*
    from "./runBudget"
}
module runBudgetMutant {
  import runBudgetCase(budgetGuard = false, concurrencyGuard = true, ownerOnly = true).*
    from "./runBudget"
}
