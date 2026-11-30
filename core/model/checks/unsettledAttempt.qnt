// An attempt that began without a result is never handed out as fresh work, and its
// duty survives the next wait. A split keeps that duty for every descendant at any
// depth, not only the direct parts. A report or drop states what the attempt found
// and what it looked at; only then may a Serial Finished successor proceed.
//
// `dirty` is the journal reading: an attempt began and nothing was reported after it.
// `faithful` is the runtime derivation: it keeps the duty through every split and
// requires observation evidence on the report and the drop. The mutant drops the duty
// below the first split and accepts a finding that carries no evidence.
module unsettledAttemptCase {
  const faithful: bool
  type Phase = Sent | Working | Reported | Dropped
  type Brief = Fresh | Observe
  type Found = None | Finished | NotStarted | Partly
  var state: {
    phase: Phase, depth: int, dirty: bool, crashed: bool, partial: bool,
    handed: Set[Brief], waited: bool, successor: bool,
    freshOnDirty: bool, lostDuty: bool, unproven: bool
  }

  action init = state' = {
    phase: Sent, depth: 0, dirty: false, crashed: false, partial: false,
    handed: Set(), waited: false, successor: false,
    freshOnDirty: false, lostDuty: false, unproven: false
  }
  action pickup = {
    nondet brief = Set(Fresh, Observe).oneOf()
    all {
      state.phase == Sent,
      not(state.dirty and brief == Fresh),
      state' = { ...state, phase: Working,
        handed: state.handed.union(Set(brief)),
        freshOnDirty: state.freshOnDirty or (state.dirty and brief == Fresh) }
    }
  }
  // A crash ends the attempt with no result: it returns to the queue, unsettled.
  action crash = all {
    state.phase == Working,
    state' = { ...state, phase: Sent, dirty: true, crashed: true }
  }
  // A partial execution is the same reading: work may have landed, nothing reported.
  action partial = all {
    state.phase == Working,
    state' = { ...state, phase: Sent, dirty: true, partial: true }
  }
  // A split adds a descendant under the standing attempt. Every descendant keeps the
  // duty; the mutant keeps it only for the first level.
  action branch = all {
    state.phase == Sent,
    state.dirty,
    state.depth < 2,
    state' = { ...state, phase: Sent, depth: state.depth + 1,
      dirty: state.dirty and (faithful or state.depth == 0),
      lostDuty: state.lostDuty or (state.dirty and not(faithful) and state.depth >= 1) }
  }
  // The next wait while the duty stands still hands out the observation instruction.
  action wait = all {
    state.phase == Working,
    state.dirty,
    state' = { ...state, waited: true }
  }
  // A report states the finding and what it looked at. Without that evidence it
  // proves nothing, so the fixed guard refuses it; the mutant records the gap.
  action report = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    nondet evidence = Set(false, true).oneOf()
    all {
      state.phase == Working,
      not(state.dirty and found == None),
      not(state.dirty and not(evidence) and faithful),
      state' = { ...state, phase: Reported, dirty: false,
        unproven: state.unproven or (state.dirty and not(evidence)) }
    }
  }
  // A started drop always states its finding and its evidence; only then may a
  // Serial Finished successor run.
  action drop = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    nondet evidence = Set(false, true).oneOf()
    all {
      state.phase == Working,
      not(found == None),
      not(not(evidence) and faithful),
      state' = { ...state, phase: Dropped, dirty: false,
        unproven: state.unproven or not(evidence) }
    }
  }
  action succeed = all {
    state.phase == Dropped,
    state' = { ...state, successor: true }
  }
  action step = any { pickup, crash, partial, branch, wait, report, drop, succeed, state' = state }

  val Safety = not(state.freshOnDirty) and not(state.lostDuty) and not(state.unproven)
  val Success = state.handed.contains(Observe) and state.crashed and state.waited and
    state.successor and state.depth == 2
  val Fault = state.handed.contains(Observe) and state.crashed and state.partial and
    state.waited and state.successor and state.depth == 2
}
module unsettledAttempt {
  import unsettledAttemptCase(faithful = true).* from "./unsettledAttempt"
}
module unsettledAttemptMutant {
  import unsettledAttemptCase(faithful = false).* from "./unsettledAttempt"
}
