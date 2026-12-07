// A wide act is never applied at relay time: it is asked to the owner first.
//
// `askGuard` makes the host open an owner ask for a wide move (end the project or
// the host's own wide judgment). Without it the move applies in the host's session
// with no owner confirmation, so an unasked wide act is recorded as done.
//
// Move equality after the owner's yes is `relayedAct`; this check keeps `moveGuard`
// at its faithful value so its one mutant certifies only the ask.
module relayedAsk {
  import relayedActCase(askGuard = true, moveGuard = true).* from "./relayedAct"
}
module relayedAskMutant {
  import relayedActCase(askGuard = false, moveGuard = true).* from "./relayedAct"
}
