// The dispatched recheck lists exactly the changed or new criteria.
//
// A Done artifact proved [R1, S1]. Accepting `V3` after `V2` must ask R3 again and
// leave S1 proved: a list that names S1 checks an unchanged criterion again, and a
// list that drops R3 closes Done without the new criterion. `exactList` is the guard;
// without it the accepted basis lists every current criterion.
//
// The older-basis refusal is `guidanceChanges`; this check keeps `exactBasis` at its
// faithful value so its one mutant certifies only the list.
module guidanceList {
  import guidanceChangesCase(exactBasis = true, exactList = true).* from "./guidanceChanges"
}
module guidanceListMutant {
  import guidanceChangesCase(exactBasis = true, exactList = false).* from "./guidanceChanges"
}
