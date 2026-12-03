// A stuck task is always shown with its task and reason, so the page and `work wait` can name
// what holds it. `showStuck` records the stuck pair; without it the task stalls with nothing
// shown and nobody can see the reason.
//
// The dead-end claim is `noDeadEnds`; this check keeps `owedMove` faithful so its one mutant
// certifies only that every stuck task is shown.
module stuckShown {
  import noDeadEndsCase(owedMove = true, showStuck = true).* from "./noDeadEnds"
}
module stuckShownMutant {
  import noDeadEndsCase(owedMove = true, showStuck = false).* from "./noDeadEnds"
}
