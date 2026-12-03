// A newer accepted setting never moves the running attempt's pin; the review that reads its
// own pinned value is `settingsPin`. `holdsPinned` refuses the acceptance's write to the
// running pin; without it the acceptance rewrites the pin and the attempt continues under
// the newer value.
//
// The read claim is `settingsPin`; this check keeps `readsPinned` faithful so its one mutant
// certifies only that the running pin is held.
module settingsPinHold {
  import settingsPinCase(readsPinned = true, holdsPinned = true).* from "./settingsPin"
}
module settingsPinHoldMutant {
  import settingsPinCase(readsPinned = true, holdsPinned = false).* from "./settingsPin"
}
