// An attempt that began without a result is never handed out as fresh work, and its
// duty survives the next wait. A report or drop states what the attempt found; only
// then may a Serial Finished successor proceed.
//
// `dirty` is the journal reading: an attempt began and nothing was reported after it.
// `derive` keeps that reading through the pickup and so through the next wait; dropping
// it loses the duty at the pickup, letting a later drop settle unknown work as fresh.
module unsettledAttemptCase {
  const derive: bool
  type Task = Sent | Working | Complete | Dropped
  type Brief = Fresh | Observe
  type Found = None | Finished | NotStarted | Partly
  var state: {
    task: Task, dirty: bool, crashed: bool, partial: bool,
    handed: Set[Brief], waited: bool, successor: bool,
    freshOnDirty: bool, lostDuty: bool
  }

  action init = state' = {
    task: Sent, dirty: false, crashed: false, partial: false,
    handed: Set(), waited: false, successor: false, freshOnDirty: false, lostDuty: false
  }
  action begin = all {
    state.task == Sent,
    not(state.dirty),
    state' = { ...state, task: Working }
  }
  action finish = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    all {
      state.task == Working,
      // A report after an unsettled attempt states what it found.
      not(state.dirty and found == None),
      state' = { ...state, task: Complete, dirty: false }
    }
  }
  // A crash ends the attempt with no result: the task returns to Sent, unsettled.
  action crash = all {
    state.task == Working,
    state' = { ...state, task: Sent, dirty: true, crashed: true }
  }
  // A partial execution is the same reading: work may have landed, nothing reported.
  action partial = all {
    state.task == Working,
    state' = { ...state, task: Sent, dirty: true, partial: true }
  }
  action pickup = {
    nondet brief = Set(Fresh, Observe).oneOf()
    all {
      state.task == Sent,
      not(state.dirty and brief == Fresh),
      state' = { ...state, task: Working,
        // The duty is not discharged by the pickup: the next wait still owes it.
        dirty: derive and state.dirty,
        lostDuty: state.lostDuty or (state.dirty and not(derive)),
        handed: state.handed.union(Set(brief)),
        freshOnDirty: state.freshOnDirty or (state.dirty and brief == Fresh) }
    }
  }
  // The next wait while the duty stands still hands out the observation instruction.
  action wait = all {
    state.task == Working,
    state.dirty,
    state' = { ...state, waited: true }
  }
  // A started drop carries the finding; only then does a Serial Finished successor run.
  action drop = {
    nondet found = Set(None, Finished, NotStarted, Partly).oneOf()
    all {
      state.task == Working,
      not(state.dirty and found == None),
      state' = { ...state, task: Dropped, dirty: false }
    }
  }
  action succeed = all {
    state.task == Dropped,
    state' = { ...state, successor: true }
  }
  action step = any { begin, finish, crash, partial, pickup, wait, drop, succeed, state' = state }

  val Safety = not(state.freshOnDirty) and not(state.lostDuty)
  val Success = state.handed.contains(Observe) and state.crashed and state.waited and state.successor
  val Fault = state.handed.contains(Observe) and state.crashed and state.partial and
    state.waited and state.successor
}
module unsettledAttempt {
  import unsettledAttemptCase(derive = true).* from "./unsettledAttempt"
}
module unsettledAttemptMutant {
  import unsettledAttemptCase(derive = false).* from "./unsettledAttempt"
}
