// An assignment, split or contract that closes a loop between tasks is refused when proposed,
// so no task waits around a cycle. `refuseLoop` refuses the closing edge; without it the
// proposal is admitted and the tasks in the loop can never run.
//
// The direct self-edge claim is `dependencyCycle`; this check keeps `refuseSelf` faithful so
// its one mutant certifies only the loop.
module dependencyLoop {
  import dependencyCycleCase(refuseSelf = true, refuseLoop = true).* from "./dependencyCycle"
}
module dependencyLoopMutant {
  import dependencyCycleCase(refuseSelf = true, refuseLoop = false).* from "./dependencyCycle"
}
