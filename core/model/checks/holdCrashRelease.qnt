// A crashed holder releases the resource a waiter needs, so the waiter is served and the
// dead hold never strands it. `crashReleases` releases the dead holder's hold; without it
// the crashed holder keeps the resource and the waiter can never take it. The fault witness
// crashes Second while it holds Group, the resource First waits for, and First is served.
//
// The release-before-wait claim is `holdWhileWaiting`; this check keeps `releaseBeforeWait`
// faithful so its one mutant certifies only the crash release.
module holdCrashRelease {
  import holdWhileWaitingCase(releaseBeforeWait = true, crashReleases = true).* from "./holdWhileWaiting"
}
module holdCrashReleaseMutant {
  import holdWhileWaitingCase(releaseBeforeWait = true, crashReleases = false).* from "./holdWhileWaiting"
}
