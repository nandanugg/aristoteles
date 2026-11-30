// An attempt that began without a result keeps its observation duty through every split
// depth: a crash or a partial execution returns it to the queue unsettled, each split
// level keeps the reading for its descendants, and a descendant's next pickup is handed
// the observation brief instead of fresh work.
//
// `began` is the journal reading: an attempt began and nothing was reported after it.
// `duty` is the derivation under test. The mutant keeps the duty only for the first split
// level, so a grandchild treats unknown work as fresh.
//
// Registered check (crash, partial execution).
module unsettledAttemptCase {
  const keepsTree: bool
  type Phase = Sent | Working
  type Brief = Fresh | Observe

  var state: {
    phase: Phase, depth: int, began: bool, duty: bool,
    crashed: bool, partial: bool, deepHandout: bool, freshOnBegan: bool
  }

  action init = state' = {
    phase: Sent, depth: 0, began: false, duty: false,
    crashed: false, partial: false, deepHandout: false, freshOnBegan: false
  }

  // A fresh brief is handed only while no attempt stands; a descendant is owed the
  // observation of the attempt its tree carries.
  action pickup = {
    nondet brief = Set(Fresh, Observe).oneOf()
    all {
      state.phase == Sent,
      not(state.duty and brief == Fresh),
      state' = { ...state, phase: Working,
        deepHandout: state.deepHandout or (state.depth == 2 and brief == Observe),
        freshOnBegan: state.freshOnBegan or (state.began and brief == Fresh) }
    }
  }
  // A crash ends the attempt with no result: it returns to the queue unsettled.
  action crash = all {
    state.phase == Working,
    state' = { ...state, phase: Sent, began: true, duty: true, crashed: true }
  }
  // A partial execution leaves the same reading: work may have landed, nothing reported.
  action partial = all {
    state.phase == Working,
    state' = { ...state, phase: Sent, began: true, duty: true, partial: true }
  }
  // A split adds a descendant under the standing attempt; every descendant keeps the
  // duty. The mutant keeps it only for the first level.
  action branch = all {
    state.phase == Sent, state.began, state.depth < 2,
    state' = { ...state, depth: state.depth + 1,
      duty: state.duty and (keepsTree or state.depth == 0) }
  }
  action step = any { pickup, crash, partial, branch, state' = state }

  // No pickup hands fresh work to an attempt that began and was never reported.
  val Safety = not(state.freshOnBegan)
  // A grandchild is handed the observation brief after a crash.
  val Success = state.crashed and state.depth == 2 and state.deepHandout
  val Fault = state.partial and state.depth == 2 and state.deepHandout
}
module unsettledAttempt {
  import unsettledAttemptCase(keepsTree = true).* from "./unsettledAttempt"
}
module unsettledAttemptMutant {
  import unsettledAttemptCase(keepsTree = false).* from "./unsettledAttempt"
}
