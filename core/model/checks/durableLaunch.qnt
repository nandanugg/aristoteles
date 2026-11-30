// A review child's run record is written before the assignment append. A process that
// dies between them leaves either a live child with no committed assignment or an
// assignment whose child never launched. On restart the first is stopped and its review
// stays Waiting; the next poll gives the second exactly one child.
//
// `launchMatchesAssignment` is the one guard: without it the restart keeps the orphan and
// starts a second child, and the next poll duplicates the launch.
module durableLaunchCase {
  const launchMatchesAssignment: bool
  type Assignment = Waiting | Assigned
  var state: {
    assignment: Assignment, children: int, launches: int, stops: int,
    orphanCrash: bool, lostLaunch: bool, reconciled: bool, recovered: bool,
  }

  action init = state' = {
    assignment: Waiting, children: 0, launches: 0, stops: 0,
    orphanCrash: false, lostLaunch: false, reconciled: false, recovered: false,
  }
  // The ordinary path: the assignment is committed and its one child starts.
  action launch = all {
    state.assignment == Waiting, state.children == 0,
    state' = { ...state, assignment: Assigned, children: 1, launches: 1 },
  }
  // The run record is written and the child starts, then the append fails and the process
  // dies: a live child with no committed assignment.
  action launchThenDie = all {
    state.assignment == Waiting, state.children == 0, not(state.reconciled),
    state' = { ...state, children: 1, launches: 1, orphanCrash: true },
  }
  // The restart matches every child to a committed assignment. The orphan is stopped and
  // the review stays Waiting; without the guard a second child starts beside the orphan.
  action restart = all {
    state.orphanCrash, state.children == 1, state.assignment == Waiting,
    if (launchMatchesAssignment)
      state' = { ...state, children: 0, stops: 1, reconciled: true }
    else
      state' = { ...state, children: 2, launches: 2 },
  }
  // The assignment append commits and the process dies before the launch.
  action assignThenDie = all {
    state.assignment == Waiting, state.children == 0,
    state' = { ...state, assignment: Assigned, launches: 0, lostLaunch: true },
  }
  // The next poll finds the assignment without a child and launches exactly one.
  action poll = all {
    state.lostLaunch, state.assignment == Assigned, state.children == 0, state.launches == 0,
    if (launchMatchesAssignment)
      state' = { ...state, children: 1, launches: 1, recovered: true }
    else
      state' = { ...state, children: 2, launches: 2, recovered: true },
  }
  action step = any { launch, launchThenDie, restart, assignThenDie, poll, state' = state }

  val Safety = all {
    // One assignment owns at most one live child.
    state.children <= 1,
    // A live child has a committed assignment; the orphan at the restart boundary is the
    // one child reconciliation is about to stop.
    state.children > 0 implies (state.assignment == Assigned or
      (state.orphanCrash and not(state.reconciled))),
    // A committed assignment whose child never launched got exactly one on the next poll.
    state.recovered implies (state.assignment == Assigned and state.children == 1 and
      state.launches == 1),
  }
  val Success = state.assignment == Assigned and state.children == 1 and state.launches == 1 and
    not(state.orphanCrash) and not(state.lostLaunch)
  // The orphan launch was stopped, its review stayed Waiting, and the later assignment whose
  // child never launched then got exactly one child on the next poll.
  val Fault = state.orphanCrash and state.reconciled and state.lostLaunch and state.recovered and
    state.children == 1 and state.stops == 1 and state.launches == 1
}
module durableLaunch { import durableLaunchCase(launchMatchesAssignment = true).* from "./durableLaunch" }
// One review, two children: the restart and the poll both duplicate the launch.
module durableLaunchMutant { import durableLaunchCase(launchMatchesAssignment = false).* from "./durableLaunch" }
